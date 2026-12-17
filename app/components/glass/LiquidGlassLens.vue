<!--
  液态玻璃滑动透镜覆层（LiquidGlassLens）：
  - 挂载在分段器/选项卡容器内，自动定位 `[role="radio"]`/`[role="tab"]` 及其 `[data-glass-highlight]` 高亮块，在切换或拖拽时生成带折射/放大效果的悬浮玻璃透镜。
  - 将选项内的文本与 SVG 图标双通道光栅化到 `back`/`front` 离屏画布（自动按 WCAG 对比度选择透视文字色），实现滑过未选中项时的玻璃放大与高亮反色过渡。
  - 支持点击平滑滑动、长按/横向拖拽自由擦洗选择并在松手时合成点击；键盘切换或减少动态模式下自动退化为瞬时定位。
-->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  SPRINGS,
  clamp,
  getGlassEngine,
  lerp,
  stepSpring,
  surfaceColorOf,
  type GlassView,
  type Rgb,
  type Spring,
} from '@/lib/liquid-glass/engine';
import { drawAround } from '@/lib/liquid-glass/dom-snapshot';
import { prefersReducedTransparency, readGlassIntensity } from '@/lib/liquid-glass/constants';

const props = withDefaults(
  defineProps<{
    value: string | number | null;
    disabled?: boolean;
  }>(),
  {
    disabled: false,
  }
);

const canvasRef = ref<HTMLCanvasElement | null>(null);

// 透镜光学缩放与拖拽交互定时常量：HOLD 为长按未选中项浮现透镜延迟，GRACE 为松手回退宽限期
const OPTION_UNITS = 80;
const OPTICS = (OPTION_UNITS * 1.35) / 120;
const TRAVEL_W = 0.12;
const TRAVEL_H = 0.35;
const HOLD = 100;
const GRACE = 80;

/** 透镜相对宿主容器的中心坐标、宽高与圆角（null 表示全胶囊形）。 */
type Box = { x: number; y: number; w: number; h: number; r: number | null };

/** 解析元素左上角圆角像素值，兼容百分比圆角。 */
function cornerOf(el: Element, w: number, h: number): number {
  const v = getComputedStyle(el).borderTopLeftRadius;
  return v.endsWith('%') ? (Math.min(w, h) * parseFloat(v)) / 100 : parseFloat(v) || 0;
}

// 按 SVG 元素与目标着色缓存序列化后的 Image 对象，避免每帧重复克隆和解码 data URI
const svgCache = new WeakMap<Element, Map<string, HTMLImageElement>>();

/** 将 DOM 中的 SVG 图标按指定前景色克隆并绘制到 2D 画布；首次解码完成后回调 `redraw` 刷新帧。 */
function drawSvg(
  ctx: CanvasRenderingContext2D,
  el: SVGSVGElement,
  color: string,
  x: number,
  y: number,
  w: number,
  h: number,
  redraw: () => void
): void {
  let byColor = svgCache.get(el);
  if (!byColor) svgCache.set(el, (byColor = new Map()));
  let img = byColor.get(color);
  if (!img) {
    const clone = el.cloneNode(true) as SVGSVGElement;
    clone.removeAttribute('class');
    clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    clone.setAttribute('width', String(w));
    clone.setAttribute('height', String(h));
    clone.style.color = color;
    img = new Image();
    img.onload = redraw;
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(clone))}`;
    byColor.set(color, img);
  }
  if (img.complete && img.naturalWidth) ctx.drawImage(img, x, y, w, h);
}

// 判断 CSS 颜色是否肉眼可见（排除 transparent 及 alpha 为 0 的颜色函数）
const isVisibleColor = (c: string) => !!c && c !== 'transparent' && !/rgba\(.*,\s*0\)$/.test(c) && !/\/\s*0\)$/.test(c);

/**
 * 递归遍历分段器 DOM，将选项背景/边框绘制到 `back`、并将文本与 SVG 图标分别以透视色和选中色绘制到 `back` 与 `front` 画布，
 * 供着色器在透镜内外无缝混合折射内容与清晰前景字形。
 */
function paintOptions(
  back: CanvasRenderingContext2D,
  front: CanvasRenderingContext2D,
  root: HTMLElement,
  selectedColor: string,
  through: (own: string) => string,
  redraw: () => void
): void {
  const o = root.getBoundingClientRect();
  let lang: string | undefined;
  try {
    lang = Intl.getCanonicalLocales(document.documentElement.lang)[0];
  } catch {
    lang = undefined;
  }

  const walk = (el: Element) => {
    if (el instanceof HTMLCanvasElement || el.hasAttribute('data-glass-highlight')) return;
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') return;
    const r = el.getBoundingClientRect();
    const x = r.left - o.left;
    const y = r.top - o.top;
    if (el instanceof SVGSVGElement) {
      if (r.width < 1 || r.height < 1) return;
      drawSvg(back, el, through(st.color), x, y, r.width, r.height, redraw);
      drawSvg(front, el, selectedColor, x, y, r.width, r.height, redraw);
      return;
    }
    if (st.display !== 'contents' && r.width > 1 && r.height > 1) {
      const radius = Math.min(parseFloat(st.borderTopLeftRadius) || 0, r.width / 2, r.height / 2);
      if (isVisibleColor(st.backgroundColor)) {
        back.beginPath();
        back.roundRect(x, y, r.width, r.height, radius);
        back.fillStyle = st.backgroundColor;
        back.fill();
      }
      const bw = parseFloat(st.borderTopWidth) || 0;
      if (bw > 0 && st.borderTopStyle !== 'none' && isVisibleColor(st.borderTopColor)) {
        back.beginPath();
        back.roundRect(x + bw / 2, y + bw / 2, r.width - bw, r.height - bw, Math.max(0, radius - bw / 2));
        back.lineWidth = bw;
        back.strokeStyle = st.borderTopColor;
        back.stroke();
      }
    }
    for (const n of el.childNodes) {
      if (n instanceof Element) {
        walk(n);
      } else if (n.nodeType === Node.TEXT_NODE && n.textContent?.trim()) {
        const range = document.createRange();
        range.selectNodeContents(n);
        const m = range.getBoundingClientRect();
        if (m.width < 1) continue;
        const raw = n.textContent.trim();
        const text =
          st.textTransform === 'uppercase'
            ? raw.toLocaleUpperCase(lang)
            : st.textTransform === 'lowercase'
              ? raw.toLocaleLowerCase(lang)
              : raw;
        for (const [ctx, color] of [
          [back, through(st.color)],
          [front, selectedColor],
        ] as const) {
          ctx.font = `${st.fontStyle} ${st.fontWeight} ${st.fontSize} ${st.fontFamily}`;
          ctx.letterSpacing = st.letterSpacing === 'normal' ? '0px' : st.letterSpacing;
          ctx.textAlign = 'left';
          ctx.textBaseline = 'alphabetic';
          const mt = ctx.measureText(text);
          ctx.fillStyle = color;
          ctx.fillText(
            text,
            m.left - o.left,
            m.top - o.top + (m.height - mt.fontBoundingBoxAscent - mt.fontBoundingBoxDescent) / 2 + mt.fontBoundingBoxAscent
          );
        }
      }
    }
  };
  walk(root);
}

let syncFn: ((slide: boolean) => void) | null = null;
let cleanupFn: (() => void) | null = null;

/** 卸载滑动透镜视图、释放定时器和全局事件监听。 */
function teardown(): void {
  cleanupFn?.();
  cleanupFn = null;
  syncFn = null;
}

/** 初始化分段器玻璃透镜并绑定指针擦洗、尺寸变化与主题变化观察器。 */
function mountLens(): void {
  teardown();
  if (typeof window === 'undefined') return;
  const canvas = canvasRef.value;
  const root = canvas?.parentElement;
  const ctx = canvas?.getContext('2d');
  const engine = props.disabled || prefersReducedTransparency() ? null : getGlassEngine();
  if (!canvas || !root || !ctx || !engine) return;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');

  // 透镜交互状态机：active 控制画布接管，apart 表示在非当前项按住生成的游离透镜，leaving 表示取消回收
  let target: Box | null = null;
  let active = false;
  let pressed = false;
  let finger = -1;
  let byKey = false;
  let dragX: number | null = null;
  let dragY: number | null = null;
  let apart = false;
  let leaving = false;
  let holdTimer = 0;
  let graceTimer = 0;
  let fade: Animation | null = null;
  let color: Rgb = [0, 0, 0];
  let surface: Rgb = [1, 1, 1];
  let selectedColor = 'white';
  let track: Rgb = [1, 1, 1];

  // 计算 sRGB 相对亮度与 WCAG 对比度，确保透镜下透视绘制的文字颜色相对轨道底色具备更高可读性
  const luminance = (c: readonly number[]) => {
    const [r, g, b] = c.map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const reads = (css: string) => {
    const c = engine.resolveColor(css);
    const a = luminance([0, 1, 2].map(i => lerp(track[i]!, c[i]!, c[3])));
    const b = luminance(track);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  };
  const through = (own: string) => (reads(selectedColor) >= reads(own) ? selectedColor : own);

  // 透镜几何与浮起状态弹簧：位置(mx/my)、尺寸(mw/mh)、圆角(mr)、按压透视度(press)与浮现缩放(bud)
  const mx: Spring = { x: 0, v: 0 };
  const my: Spring = { x: 0, v: 0 };
  const mw: Spring = { x: 0, v: 0 };
  const mh: Spring = { x: 0, v: 0 };
  const mr: Spring = { x: 0, v: 0 };
  const press: Spring = { x: 0, v: 0 };
  const bud: Spring = { x: 1, v: 0 };

  const place = (b: Box) => {
    mx.x = b.x;
    my.x = b.y;
    mw.x = b.w;
    mh.x = b.h;
    mr.x = b.r ?? Math.min(b.w, b.h) / 2;
    mx.v = my.v = mw.v = mh.v = mr.v = 0;
  };
  const options = () =>
    [...root.querySelectorAll<HTMLElement>('[role="radio"], [role="tab"]')].map(el => {
      const a = root.getBoundingClientRect();
      const b = el.getBoundingClientRect();
      return { el, x: b.left - a.left + b.width / 2, y: b.top - a.top + b.height / 2, w: b.width, h: b.height };
    });
  // 查找距离指针最近的选项（垂直偏差赋予 4 倍权重以兼容多行网格选项卡）
  const nearest = (x: number, y: number) => {
    let best: ReturnType<typeof options>[number] | null = null;
    let d = Infinity;
    for (const o of options()) {
      const dd = Math.abs(o.x - x) + Math.abs(o.y - y) * 4;
      if (dd < d) {
        d = dd;
        best = o;
      }
    }
    return best;
  };
  // 结束 WebGL 透镜接管并移除宿主标记，使底层 DOM 高亮重新显现；延时 400ms 重采稳定后的选中文字色
  const stop = () => {
    active = false;
    press.x = press.v = 0;
    apart = leaving = false;
    bud.x = 1;
    bud.v = 0;
    fade?.cancel();
    fade = null;
    if (target) place(target);
    delete root.dataset.glassMoving;
    delete root.dataset.glassTraveling;
    view.dirty = true;
    setTimeout(() => {
      const el = root.querySelector('[data-glass-highlight]')?.parentElement;
      if (!active && el) selectedColor = getComputedStyle(el).color;
    }, 400);
  };
  let wasTraveling = false;
  const start = () => {
    if (active || !target) return;
    place(target);
    active = true;
  };

  const view: GlassView = {
    canvas,
    ctx,
    dirty: false,
    visible: false,
    step: (dt, still) => {
      if (!active || !target) return false;
      if (still) {
        stop();
        return false;
      }
      let goal: Box = target;
      if (dragX !== null) {
        const all = options();
        const near = nearest(dragX, dragY ?? my.x);
        if (near && all.length) {
          const xs = all.map(o => o.x);
          goal = { x: clamp(dragX, Math.min(...xs), Math.max(...xs)), y: near.y, w: near.w, h: near.h, r: target.r };
        }
      } else if (apart) {
        goal = { x: mx.x, y: my.x, w: mw.x, h: mh.x, r: target.r };
      }
      const spring = dragX !== null ? SPRINGS.drag : SPRINGS.slide;
      const a = stepSpring(mx, goal.x, spring, dt);
      const b = stepSpring(my, goal.y, spring, dt);
      const c = stepSpring(mw, goal.w, spring, dt);
      const d = stepSpring(mh, goal.h, spring, dt);
      const f = goal.r !== null && stepSpring(mr, goal.r, spring, dt);
      // 透镜刚抵达目标选项时触发一闪短暂高光（brief light）强化落位反馈
      const traveling = dragX === null && Math.hypot(mx.x - goal.x, my.x - goal.y) > target.w * 0.06;
      if (wasTraveling && !traveling && !pressed && !apart && !leaving) engine.light(view, { brief: true });
      wasTraveling = traveling;
      const open = pressed || traveling || apart;
      if (!open || leaving) delete root.dataset.glassTraveling;
      else if ('glassMoving' in root.dataset) root.dataset.glassTraveling = '';
      const e = stepSpring(press, open ? 1 : 0, SPRINGS.press, dt);
      const g = stepSpring(bud, leaving ? 0 : 1, SPRINGS.press, dt);
      if (leaving && bud.x < 0.02) {
        stop();
        return false;
      }
      const moving = a || b || c || d || e || f || g;
      if (!moving && !pressed && !apart && !engine.lit(view)) stop();
      return moving;
    },
    lens: () => {
      if (!active || !target) return null;
      const s = clamp(bud.x, 0, 1.15);
      if (s < 0.02) return null;
      const p = clamp(press.x, -0.12, 1.15);
      const pc = clamp(press.x);
      const frost = 1 - pc;
      const padX = 16;
      const tall = Math.max(target.h, mh.x);
      const padTop = Math.round(tall * 0.3 + 6);
      const padBottom = Math.round(tall * 1.1 + 8);
      const box = root.getBoundingClientRect();
      const unit = (mh.x / OPTION_UNITS) * s;
      const swell = 1 + TRAVEL_H * p;
      const hx = (mw.x / 2) * (1 + TRAVEL_W * p) * s;
      const hy = (mh.x / 2) * swell * s;
      const bevel = lerp(OPTION_UNITS * 0.42, 62 * OPTICS, pc);
      const pill = target.r === null;
      const radius = pill ? 999 : Math.min(mr.x * swell * s, hx, hy);
      const subtle = readGlassIntensity() === 'subtle';
      const refractFactor = subtle ? 0.55 : 1;
      const dispersionFactor = subtle ? 0.35 : 1;
      return {
        left: -padX,
        top: -padTop,
        width: root.offsetWidth + 2 * padX,
        height: root.offsetHeight + padTop + padBottom,
        unit,
        cx: padX + mx.x,
        cy: padTop + my.x,
        hx,
        hy,
        radius,
        bodyX: 0,
        bevel: pill ? bevel : Math.min(bevel, (radius / unit) * 1.2),
        band: pill ? undefined : bevel * 0.35,
        shadow: 0.12 * lerp(0.55, 1, pc),
        shadowSoftness: 34 * OPTICS * lerp(0.6, 1, pc),
        shadowOffset: 22 * OPTICS * lerp(0.5, 1, pc),
        strength: pc,
        color,
        surface,
        edgeClear: 0,
        refraction: {
          paint: (back, front) => {
            back.translate(padX, padTop);
            front.translate(padX, padTop);
            paintOptions(back, front, root, selectedColor, through, () => {
              view.dirty = true;
              engine.wake();
            });
          },
          refract: lerp(6, 37, pc) * OPTICS * lerp(0.06, 1, pc) * refractFactor,
          magnify: 0.12 * pc,
          dispersion: 0.12 * pc * dispersionFactor,
          blurCenter: lerp(0.35, 4, frost),
          blurEdge: lerp(2.2, 4, frost),
          frost,
        },
        cursorLight: true,
        pointerLight: true,
        reflection: {
          height: tall,
          paint: (around, reach) => {
            drawAround(
              around,
              document.body,
              {
                left: box.left - padX,
                top: box.top - padTop,
                width: root.offsetWidth + 2 * padX,
                height: root.offsetHeight + padTop + padBottom,
              },
              reach,
              {
                skip: el => el === canvas || el.hasAttribute('data-glass-skip'),
                onStale: () => {
                  view.dirty = true;
                  engine.wake();
                },
              }
            );
          },
        },
        screenX: box.left + mx.x,
        screenY: box.top + my.x,
      };
    },
    drawn: () => {
      if (!active || 'glassMoving' in root.dataset) return;
      root.dataset.glassMoving = '';
      root.dataset.glassTraveling = '';
    },
    lost: () => {
      clearTimeout(holdTimer);
      clearTimeout(graceTimer);
      pressed = false;
      finger = -1;
      dragX = dragY = null;
      stop();
    },
  };

  // 量测当前带有 [data-glass-highlight] 的选中项几何、高亮底色、轨道背景色与选中文字色
  const measure = (): Box | null => {
    const hl = root.querySelector<HTMLElement>('[data-glass-highlight]');
    const el = hl?.parentElement;
    if (!hl || !el) return null;
    const a = root.getBoundingClientRect();
    const b = el.getBoundingClientRect();
    if (b.width < 2 || b.height < 2) return null;
    const c = engine.resolveColor(getComputedStyle(hl).backgroundColor);
    color = [c[0], c[1], c[2]];
    const s = engine.resolveColor(surfaceColorOf(root.parentElement));
    surface = [s[0], s[1], s[2]];
    const t = engine.resolveColor(getComputedStyle(root).backgroundColor);
    track = [lerp(s[0], t[0], t[3]), lerp(s[1], t[1], t[3]), lerp(s[2], t[2], t[3])];
    const st = getComputedStyle(el);
    if (!active) selectedColor = st.color;
    let r = cornerOf(hl, b.width, b.height);
    if (st.overflowX !== 'visible' || st.overflowY !== 'visible') r = Math.max(r, cornerOf(el, b.width, b.height));
    const w = b.width;
    const h = b.height;
    return { x: b.left - a.left + w / 2, y: b.top - a.top + h / 2, w, h, r: r >= Math.min(w, h) / 2 - 0.5 ? null : r };
  };

  // 同步外部 value 变化：slide=true 且非键盘切换/非减少动态时启动平滑滑动过渡，否则直接瞬时落位
  const sync = (slide: boolean) => {
    const keepColor = selectedColor;
    const old = target;
    const next = measure();
    const same =
      !!next &&
      !!old &&
      Math.abs(next.x - old.x) < 0.5 &&
      Math.abs(next.y - old.y) < 0.5 &&
      Math.abs(next.w - old.w) < 0.5 &&
      Math.abs(next.h - old.h) < 0.5 &&
      next.r === old.r;
    if (same) return;
    if (apart) {
      apart = leaving = false;
      clearTimeout(graceTimer);
      fade?.cancel();
      fade = null;
    }
    if (!slide || byKey || !next || !old || !view.visible || reduced.matches) {
      target = next;
      if (active && !pressed) stop();
      return;
    }
    selectedColor = keepColor;
    start();
    target = next;
    engine.wake();
  };
  syncFn = sync;
  sync(false);

  let downX = 0;
  let downY = 0;
  let moved = false;
  const localX = (e: PointerEvent) => e.clientX - root.getBoundingClientRect().left;
  // 在非当前选中项上长按或开始拖动时，于按压处渐显游离玻璃透镜并淡出原选中项高亮
  const appear = () => {
    holdTimer = 0;
    if (!pressed || active || !target || !view.visible) return;
    const x = dragX ?? downX;
    const near = nearest(x, downY);
    if (!near) return;
    const xs = options().map(o => o.x);
    place({ x: clamp(x, Math.min(...xs), Math.max(...xs)), y: near.y, w: near.w, h: near.h, r: target.r });
    bud.x = bud.v = 0;
    press.x = 1;
    press.v = 0;
    apart = active = true;
    dragX = x;
    dragY = downY;
    const hl = root.querySelector('[data-glass-highlight]');
    fade = hl?.animate([{ opacity: getComputedStyle(hl).opacity }, { opacity: 0 }], { duration: 140, easing: 'ease-out', fill: 'both' }) ?? null;
    engine.wake();
  };
  const leave = () => {
    graceTimer = 0;
    if (!apart || pressed) return;
    leaving = true;
    fade?.reverse();
    engine.wake();
  };
  const onMove = (e: PointerEvent) => {
    if (e.pointerId !== finger) return;
    const x = localX(e);
    if (!moved && Math.abs(x - downX) < 4) return;
    moved = true;
    dragX = x;
    if (holdTimer) {
      clearTimeout(holdTimer);
      appear();
    }
    engine.wake();
  };
  const onUp = (e: PointerEvent) => {
    if (e.pointerId !== finger) return;
    finger = -1;
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    clearTimeout(holdTimer);
    holdTimer = 0;
    pressed = false;
    // 拖拽结束时定位最近选项；若不同于当前选中项，合成 mousedown + click 触发业务侧状态更新
    if (moved && dragX !== null && e.type === 'pointerup') {
      const near = nearest(dragX, dragY ?? my.x);
      if (near && !near.el.querySelector('[data-glass-highlight]')) {
        near.el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        near.el.click();
      } else {
        apart = false;
      }
    }
    if (apart) {
      if (e.type === 'pointercancel') leave();
      else graceTimer = window.setTimeout(leave, GRACE);
    }
    dragX = dragY = null;
    engine.wake();
  };
  const onDown = (e: PointerEvent) => {
    byKey = false;
    if (e.button !== 0 || finger !== -1 || reduced.matches || !target || !view.visible) return;
    const option = e.target instanceof Element ? e.target.closest('[role="radio"], [role="tab"]') : null;
    if (!option) return;
    clearTimeout(holdTimer);
    clearTimeout(graceTimer);
    if (leaving) stop();
    pressed = true;
    finger = e.pointerId;
    moved = false;
    downX = localX(e);
    downY = e.clientY - root.getBoundingClientRect().top;
    const other =
      !active &&
      !option.querySelector('[data-glass-highlight]') &&
      !option.matches(':disabled, [aria-disabled="true"], [data-disabled]');
    if (other) holdTimer = window.setTimeout(appear, HOLD);
    else start();
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    engine.wake();
  };
  const onKey = () => {
    byKey = true;
  };
  root.addEventListener('pointerdown', onDown);
  root.addEventListener('keydown', onKey, { capture: true });
  const touchAction = root.style.touchAction;
  root.style.touchAction = 'pan-y';
  const io = new IntersectionObserver(([entry]) => {
    view.visible = !!entry?.isIntersecting;
  });
  io.observe(root);
  const ro = new ResizeObserver(() => {
    if (!active) sync(false);
  });
  ro.observe(root);
  const htmlMo = new MutationObserver(() => {
    sync(false);
    view.dirty = true;
    engine.wake();
  });
  htmlMo.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'data-glass-intensity'],
  });
  engine.add(view);

  cleanupFn = () => {
    engine.remove(view);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    io.disconnect();
    ro.disconnect();
    htmlMo.disconnect();
    root.removeEventListener('pointerdown', onDown);
    root.removeEventListener('keydown', onKey, { capture: true });
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    clearTimeout(holdTimer);
    clearTimeout(graceTimer);
    fade?.cancel();
    root.style.touchAction = touchAction;
    delete root.dataset.glassMoving;
    delete root.dataset.glassTraveling;
  };
}

let rtMedia: MediaQueryList | null = null;
const onRtChange = () => mountLens();

onMounted(() => {
  mountLens();
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    rtMedia = window.matchMedia('(prefers-reduced-transparency: reduce)');
    rtMedia.addEventListener('change', onRtChange);
  }
});

watch(
  () => props.disabled,
  () => mountLens(),
  { flush: 'post' }
);

watch(
  () => props.value,
  () => syncFn?.(true),
  { flush: 'post' }
);

onBeforeUnmount(() => {
  rtMedia?.removeEventListener('change', onRtChange);
  teardown();
});
</script>

<template>
  <canvas
    ref="canvasRef"
    data-glass-canvas=""
    aria-hidden="true"
    style="position: absolute; z-index: 30; max-width: none; pointer-events: none; width: 0; height: 0"
  />
</template>
