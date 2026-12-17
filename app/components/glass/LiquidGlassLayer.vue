<!--
  通用液态玻璃核心渲染层（LiquidGlassLayer）：
  - 挂载于任意带 `data-glass-host` 的宿主元素内部，将其注册为 WebGL2 `GlassEngine` 视图，实现透明折射（`clear`）与着色玻璃（`tinted`）两种材质。
  - 内置多自由度弹簧物理系统（按压/悬停膨胀、光标拉扯反向补偿、单/多液滴分裂融合 `data-glass-drop`、点头脉冲 `--glass-bend`）。
  - 针对 `clear` 材质实现带 `slack` 缓冲区的离屏 DOM 快照复用、粘性/固定元素碰撞检测与防抖静置重绘（`whenSettled`），兼顾滚动流畅度与光学保真度。
-->
<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  BUD,
  DESIGN_HEIGHT,
  PULL,
  SPRINGS,
  clamp,
  cohesionSoftness,
  getGlassEngine,
  lerp,
  mixRgb,
  rgbCss,
  smooth,
  stepSpring,
  surfaceColorOf,
  type GlassView,
  type Rgb,
  type Spring,
} from '@/lib/liquid-glass/engine';
import { drawAround, drawDom } from '@/lib/liquid-glass/dom-snapshot';
import {
  prefersReducedTransparency,
  readGlassIntensity,
  type GlassDroplet,
  type GlassMaterial,
  type GlassOptics,
} from '@/lib/liquid-glass/constants';

const props = withDefaults(
  defineProps<{
    material?: GlassMaterial;
    droplet?: GlassDroplet;
    tint?: number;
    blur?: number;
    backdrop?: string;
    live?: boolean;
    slack?: number | { x?: number; y?: number; fixedWidth?: boolean };
    except?: string;
    trigger?: string;
    disabled?: boolean;
    swell?: boolean;
    pull?: boolean;
    restHeight?: number;
    optics?: GlassOptics;
  }>(),
  {
    material: 'clear',
    droplet: 'none',
    tint: 0.6,
    blur: 0,
    backdrop: undefined,
    live: false,
    slack: 0,
    except: undefined,
    trigger: undefined,
    disabled: false,
    swell: true,
    pull: true,
    restHeight: undefined,
    optics: undefined,
  }
);

const canvasRef = ref<HTMLCanvasElement | null>(null);

// 交互形变、液滴间距、点头脉冲、静置重绘节流与画布尺寸步进常量
const PRESS_SCALE = 1.08;
const HOVER_SCALE = 1.04;
const HOVER_GROW = 0.08;
const MAX_GROW_PX = 6;
const DROPLET_GAP = 0.25;
const PULSE = 0.16;
const NOD_AT = 0.15;
const PULSE_KICK = { x: 24, y: 20 };
const PULSE_BEND = { amount: 0.5, in: 30, out: 5, even: 4, back: 12 };
const SETTLE = { after: 120, apart: 50 };
const GROW = 24;
const GROW_WIDE = 128;

// 跨实例共享的静置重绘调度时间戳：滚动停止后错峰（间隔 SETTLE.apart）刷新各玻璃层快照，避免同帧卡顿
let settleFrom = 0;
let movedAt = 0;

/** 在滚动与位移均静默 `SETTLE.after` 毫秒后，按全局错峰窗口调度一次高保真重绘。 */
function whenSettled(hold: (timer: number) => void, take: () => void): void {
  const settle = () => {
    const wait = Math.max(settleFrom, movedAt + SETTLE.after) - performance.now();
    if (wait > 0) {
      hold(window.setTimeout(settle, wait));
      return;
    }
    settleFrom = performance.now() + SETTLE.apart;
    hold(0);
    take();
  };
  hold(window.setTimeout(settle, SETTLE.after));
}

// 暴露给响应式 watcher 的生命周期钩子：清理视图、标脏刷新、触发液滴切换脉冲
let cleanupFn: (() => void) | null = null;
let pokeFn: (() => void) | null = null;
let nodFn: (() => void) | null = null;
let lastDroplet: GlassDroplet = props.droplet;

/** 注销当前 GlassView、清理观察器与宿主 DOM 状态属性。 */
function teardown(): void {
  cleanupFn?.();
  cleanupFn = null;
  pokeFn = null;
  nodFn = null;
}

/** 初始化并挂载液态玻璃渲染层到宿主元素；禁用或减弱透明度偏好下直接跳过，保留 CSS 降级样式。 */
function mountLayer(): void {
  teardown();
  if (typeof window === 'undefined') return;
  const canvas = canvasRef.value;
  const host = canvas?.parentElement;
  const ctx = canvas?.getContext('2d');
  const reducedTransparency = prefersReducedTransparency();
  const engine = props.disabled || reducedTransparency ? null : getGlassEngine();
  if (!canvas || !host || !ctx || !engine) return;

  const clear = props.material === 'clear';
  const roomX = Math.max(0, typeof props.slack === 'number' ? props.slack : (props.slack?.x ?? 0));
  const roomY = Math.max(0, typeof props.slack === 'number' ? props.slack : (props.slack?.y ?? 0));
  const fixedWidth = typeof props.slack === 'object' && !!props.slack.fixedWidth;

  // 宿主几何与采样色状态；color/border 使用二元组 [from, to] 配合 colorT 实现着色材质平滑过渡
  let w = 0;
  let h = 0;
  let hasDroplet = false;
  let corner: number | null = null;
  let corners: [number, number, number, number] | null = null;
  let surface: Rgb = [1, 1, 1];
  let color: [Rgb, Rgb] = [
    [1, 1, 1],
    [1, 1, 1],
  ];
  let border: [Rgb, Rgb] | null = null;
  let borderAlpha = 1;
  let outline: { color: Rgb; alpha: number } | null = null;
  let darkGlass = false;
  let colorT = 1;
  let unpaintable = false;
  let sampled = false;
  let pressed = false;
  let hovered = false;
  let ready = false;

  // 背景 DOM 快照缓存：记录抓取区域、过采样留白（ex/ey）、变换矩阵及相交的 fixed/sticky 元素以判断可否平移复用
  const page = {
    canvas: document.createElement('canvas'),
    ctx: null as CanvasRenderingContext2D | null,
    key: '',
    at: 0,
    stale: true,
    fill: '',
    size: '',
    lx: 0,
    ly: 0,
    sx: 0,
    sy: 0,
    pinned: [] as Element[],
    painted: [] as Element[],
    pins: [] as { left: number; top: number; right: number; bottom: number }[],
    rigid: false,
    ex: 0,
    ey: 0,
    a: 1,
    d: 1,
    e: 0,
    f: 0,
    box: { left: 0, top: 0, right: 0, bottom: 0 },
    read: '',
    scrolled: false,
    timer: 0,
    near: undefined as Element[] | undefined,
  };

  // 核心物理弹簧：按压、水平/垂直悬停微涨、宿主整体缩放与液滴分离进度
  const press: Spring = { x: 0, v: 0 };
  const growX: Spring = { x: 0, v: 0 };
  const growY: Spring = { x: 0, v: 0 };
  const scale: Spring = { x: 1, v: 0 };
  const drop: Spring = { x: 0, v: 0 };
  let buds: { x: number; y: number; r: number; el: HTMLElement }[] = [];
  const rode: string[] = [];

  // 将第 i 个液滴子元素的实时位移与缩放同步为 CSS 自定义属性（带字符串去重避免冗余样式写入）
  const ride = (i: number, dx: number, size: number, out: number) => {
    const key = `${dx.toFixed(1)}|${size.toFixed(3)}|${out.toFixed(3)}`;
    if (rode[i] === key) return;
    rode[i] = key;
    const style = buds[i]?.el.style;
    if (!style) return;
    style.setProperty('--glass-drop-x', `${dx.toFixed(1)}px`);
    style.setProperty('--glass-drop-size', size.toFixed(3));
    style.setProperty('--glass-drop-out', out.toFixed(3));
  };

  let budPull = 0;
  let budClock = 0;
  const budSprings: Spring[] = [];
  let closing = 0;
  let settle = 0;
  let nod = 0;
  let nodDue = false;
  // 悬停态下施加弹簧速度冲量，非悬停态下激发短暂 nod 脉冲
  const playNod = () => {
    nodDue = false;
    if (hovered) {
      growX.v += PULSE_KICK.x;
      growY.v += PULSE_KICK.y;
    } else {
      nod = PULSE;
    }
  };
  let bend = 0;
  let bendFrom = 0;
  let bent = '';
  let unstretched = '';
  let unstretchedAt = '';
  const setBend = (next: string) => {
    if (bent === next) return;
    bent = next;
    if (next) host.style.setProperty('--glass-bend', next);
    else host.style.removeProperty('--glass-bend');
  };
  // 限制大尺寸宿主的最大绝对像素扩张量不超过 MAX_GROW_PX
  const maxScale = () => 1 + (2 * MAX_GROW_PX) / Math.max(w, 1);

  const view: GlassView = {
    canvas,
    ctx,
    dirty: true,
    visible: false,
    button: props.swell,
    pull: props.pull && props.swell,
    grow: 1,
    // 物理步进回调：驱动按压/悬停/缩放/多液滴交错弹出弹簧及颜色插值；返回 true 表示需继续请求下一帧
    step: (dt, still) => {
      if (still) {
        // 减少动态偏好下跳过弹簧过程，直接落位至终态并清除弹性形变变量
        press.x = growX.x = growY.x = press.v = growX.v = growY.v = 0;
        drop.x = hasDroplet && props.droplet === 'apart' ? 1 : 0;
        drop.v = 0;
        for (const b of budSprings) {
          b.x = drop.x;
          b.v = 0;
        }
        closing = drop.x ? 0 : 1;
        bendFrom = hovered ? 1 : 0;
        settle = nod = bend = 0;
        nodDue = false;
        setBend('');
        scale.x = 1;
        view.grow = 1;
        if (colorT !== 1) view.dirty = true;
        colorT = 1;
        return false;
      }
      const greeting = settle > 0;
      settle = Math.max(0, settle - dt);
      const nodding = nod > 0;
      nod = Math.max(0, nod - dt);
      const hov = hovered || greeting || nodding ? 1 : 0;
      const down = pressed || (props.swell && view.held === true) || greeting;
      const targetScale = down
        ? Math.min(PRESS_SCALE, maxScale())
        : hov
          ? Math.min(HOVER_SCALE, maxScale())
          : 1;
      const a = stepSpring(press, down ? 1 : 0, SPRINGS.press, dt);
      const b = stepSpring(growX, hov, SPRINGS.hoverX, dt);
      const c = stepSpring(growY, hov, SPRINGS.hoverY, dt);
      const d = stepSpring(scale, targetScale, SPRINGS.press, dt);
      const apart = props.droplet === 'apart' && view.visible && !pressed;
      const row = buds.length > 0;
      let e = hasDroplet
        ? stepSpring(
            drop,
            apart ? 1 : 0,
            row
              ? apart
                ? SPRINGS.budBody
                : SPRINGS.budIn
              : apart
                ? SPRINGS.dropletOut
                : SPRINGS.dropletIn,
            dt
          )
        : false;
      budClock = row && apart ? budClock + dt : 0;
      for (let i = 0; i < buds.length; i++) {
        const out = apart && budClock >= BUD.wait + (i ? BUD.lead + (i - 1) * BUD.stagger : 0);
        if (
          stepSpring(
            (budSprings[i] ??= { x: 0, v: 0 }),
            out ? 1 : 0,
            out ? SPRINGS.budOut : SPRINGS.budIn,
            dt
          ) ||
          (apart && !out)
        ) {
          e = true;
        }
      }
      closing = clamp(closing + (apart ? -1 : 1) * dt * 12);
      if (nodDue && (apart || drop.x < NOD_AT)) playNod();
      bend = clamp(
        bend + ((greeting ? 1 : 0) - bend) * Math.min(1, dt * (greeting ? PULSE_BEND.in : PULSE_BEND.out))
      );
      if (!greeting && bend < 0.004) bend = 0;
      bendFrom = clamp(
        bendFrom +
          (hov - bendFrom) * Math.min(1, dt * (hov > bendFrom ? PULSE_BEND.even : PULSE_BEND.back))
      );
      const by = bend * PULSE_BEND.amount * 2 * HOVER_GROW;
      setBend(
        bend
          ? `${(1 + (by * (growX.x - bendFrom) * h) / Math.max(w, 1)).toFixed(4)} ${(1 + by * (growY.x - bendFrom)).toFixed(4)}`
          : ''
      );
      view.grow = scale.x;
      const fading = 1 - colorT > 0.004;
      colorT = fading ? colorT + (1 - colorT) * Math.min(1, dt * 14) : 1;
      return (
        a ||
        b ||
        c ||
        d ||
        e ||
        greeting ||
        nodding ||
        nodDue ||
        bend > 0 ||
        fading ||
        (clear && props.live && view.visible)
      );
    },
    // 构建本帧 WebGL 透镜描述符：refresh 时重新量测宿主几何、圆角、液滴槽位及采样色
    lens: (refresh) => {
      const o = props.optics;
      const subtle = readGlassIntensity() === 'subtle';
      if (refresh) {
        w = host.offsetWidth;
        h = host.offsetHeight;
        const style = getComputedStyle(host);
        const pxOf = (rounding: string) =>
          rounding.endsWith('%') ? (Math.min(w, h) * parseFloat(rounding)) / 100 : parseFloat(rounding) || 0;
        const px = pxOf(style.borderTopLeftRadius);
        corner = px >= Math.min(w, h) / 2 - 0.5 ? null : px;
        const four: [number, number, number, number] = [
          px,
          pxOf(style.borderTopRightRadius),
          pxOf(style.borderBottomRightRadius),
          pxOf(style.borderBottomLeftRadius),
        ];
        corners = corner !== null && four.some(r => Math.abs(r - px) > 0.01) ? four : null;
        const had = hasDroplet;
        // 扫描带 data-glass-drop 标记的直接子元素：多于 1 个时进入多液滴阵列模式（最多 4 个）
        const marked =
          props.droplet === 'none'
            ? []
            : ([...host.children].filter(c => c.hasAttribute('data-glass-drop')) as HTMLElement[]);
        hasDroplet = marked.length > 0;
        buds =
          marked.length > 1
            ? marked
                .map(el => ({
                  x: el.offsetLeft + host.clientLeft + el.offsetWidth / 2 - w / 2,
                  y: el.offsetTop + host.clientTop + el.offsetHeight / 2 - h / 2,
                  r: el.offsetWidth / 2,
                  el,
                }))
                .sort((a, b) => a.x - b.x)
                .slice(0, 4)
            : [];
        rode.length = 0;
        budPull = buds.length
          ? Math.max(0, w / 2 - (buds[0]!.x - buds[0]!.r - Math.max(0, buds[1]!.x - buds[1]!.r - buds[0]!.x - buds[0]!.r)))
          : 0;
        if (hasDroplet !== had) engine.wake();
        const s = engine.resolveColor(surfaceColorOf(host.parentElement));
        surface = [s[0], s[1], s[2]];
        if (clear) {
          // 透明材质：根据父表面亮度自动推导浅/深玻璃基调，写入 data-glass-tone 供文字对比度样式响应
          const luminance = 0.2126 * surface[0] + 0.7152 * surface[1] + 0.0722 * surface[2];
          const custom =
            o?.tintColor ||
            getComputedStyle(host).getPropertyValue('--glass-tint').trim() ||
            (luminance > 0.5 ? '' : (o?.dark?.tintColor ?? ''));
          const t = custom ? engine.resolveColor(custom) : null;
          const tc: Rgb = t ? [t[0], t[1], t[2]] : luminance > 0.5 ? [1, 1, 1] : [0, 0, 0];
          const tone = 0.2126 * tc[0] + 0.7152 * tc[1] + 0.0722 * tc[2] > 0.5 ? 'light' : 'dark';
          if (host.dataset.glassTone !== tone) host.dataset.glassTone = tone;
          darkGlass = tone === 'dark';
          color = [tc, tc];
          const line = darkGlass ? { ...o, ...o?.dark } : o;
          const bc = line?.borderColor && (line.borderAlpha ?? 0) > 0 ? engine.resolveColor(line.borderColor) : null;
          border = bc
            ? [
                [bc[0], bc[1], bc[2]],
                [bc[0], bc[1], bc[2]],
              ]
            : null;
          borderAlpha = bc ? clamp((line?.borderAlpha ?? 0) * bc[3]) : 1;
          const oc = (line?.outlineAlpha ?? 0) > 0 ? engine.resolveColor(line?.outlineColor || '#000000') : null;
          outline = oc ? { color: [oc[0], oc[1], oc[2]], alpha: clamp((line?.outlineAlpha ?? 0) * oc[3]) } : null;
          colorT = 1;
          sampled = true;
        } else {
          // 着色材质：临时关闭过渡与 data-glass-ready 以准确读取宿主原始背景色和实线边框色；
          // 遇到渐变背景或非实线边框时标记 unpaintable 退回浏览器原生绘制
          const hadReady = 'glassReady' in host.dataset;
          const transition = host.style.transition;
          host.style.transition = 'none';
          if (hadReady) delete host.dataset.glassReady;
          const st = getComputedStyle(host);
          const fill = engine.resolveColor(st.backgroundColor);
          const bw = st.borderTopStyle === 'solid' ? parseFloat(st.borderTopWidth) || 0 : 0;
          const bc = engine.resolveColor(st.borderTopColor);
          const cannot = st.backgroundImage !== 'none' || (st.borderTopStyle !== 'solid' && st.borderTopStyle !== 'none');
          if (hadReady) {
            host.dataset.glassReady = '';
            void getComputedStyle(host).backgroundColor;
          }
          host.style.transition = transition;
          const next = mixRgb(surface, [fill[0], fill[1], fill[2]], fill[3]);
          const nextBorder: Rgb | null = bw > 0 && bc[3] > 0.02 ? mixRgb(next, [bc[0], bc[1], bc[2]], bc[3]) : null;
          unpaintable = cannot || (fill[3] < 0.02 && !nextBorder);
          const now = sampled ? mixRgb(color[0], color[1], colorT) : next;
          const nowBorder = sampled && border ? mixRgb(border[0], border[1], colorT) : (nextBorder ?? next);
          const changed = sampled && (now.some((v, i) => Math.abs(v - next[i]!) > 0.004) || !!border !== !!nextBorder);
          color = [now, next];
          border = nextBorder ? [nowBorder, nextBorder] : null;
          colorT = changed ? 0 : 1;
          sampled = true;
          if (changed) engine.wake();
        }
      }
      if (w < 2 || h < 2) return null;
      if (unpaintable) {
        if (ready) {
          ready = false;
          delete host.dataset.glassReady;
        }
        return null;
      }

      const p = clamp(press.x, -0.12, 1.15);
      const s = Math.max(0.5, scale.x);
      const k = lerp(1, Math.min(PRESS_SCALE, maxScale()), p) / s;
      const grow = (h * HOVER_GROW) / s;
      const row = buds.length > 0;
      const t = hasDroplet ? clamp(drop.x, 0, row ? 1.2 : 1.06) : 0;
      const pullDist = row ? budPull * t : h * (1 + DROPLET_GAP) * t;
      const sh = Math.max(1, props.restHeight ?? h);
      const hy = (h / 2) * k + grow * growY.x;
      const dropX = (w / 2 - h / 2) * k + grow * lerp(growX.x - growY.x, growX.x * 0.5, smooth(0, 0.15, t));
      const swing = row ? Math.ceil((buds[buds.length - 1]!.x - (w / 2 - budPull)) * BUD.overshoot) + 2 : 0;
      const reach = Math.max((w / 2) * k + grow * growX.x, !row && t > 0.001 ? dropX + hy : 0);
      const px = view.pulled?.sx ?? 1;
      const py = view.pulled?.sy ?? 1;
      const most = px === 1 && py === 1 ? 0 : Math.max(w, h) <= PULL.smallUntil ? PULL.smallStretchMax : PULL.stretchMax;
      const melt = props.swell ? Math.ceil(cohesionSoftness(h) / 4) + 3 : 0;
      const cast = (o?.shadow ?? 1) > 0;
      const softly = (props.swell ? 34 : 34 * 0.6) * Math.max(0.05, o?.shadowSoftness ?? 1) * 1.5;
      const below = ((props.swell ? 22 : 22 * 0.5) * Math.max(0, o?.shadowOffset ?? 1) * 1.6 + softly) / DESIGN_HEIGHT;
      const beside = cast && (o?.shadowSoftness ?? 1) > 1 ? Math.ceil((sh * softly) / DESIGN_HEIGHT) + 8 : 0;
      const bevelWidth =
        o?.bendMode !== 'bezel'
          ? 0
          : o.bendDepth === undefined
            ? Math.min(0.3 * Math.min(w, h), 36)
            : (clamp(o.bendDepth) * Math.min(w, h)) / 2;
      const refractionFactor = subtle ? 0.55 : 1;
      const dispersionFactor = subtle ? 0.35 : 1;
      const bezel =
        bevelWidth > 0
          ? {
              depth: bevelWidth,
              bend: (o?.refraction ?? 2) * refractionFactor * 0.5 * bevelWidth,
              zoom: o?.zoom,
              split: 0.2 * Math.max(0, (o?.dispersion ?? 0.6) * dispersionFactor),
              shine: o?.rimShine,
            }
          : undefined;
      const outward = bezel && bezel.bend < 0 ? Math.ceil(-bezel.bend) + 2 : 0;
      const padX = Math.max(8, Math.ceil(reach * (1 + most) - w / 2 + 2), melt, swing, beside, outward);
      const above = Math.max(10, Math.ceil(hy * (1 + most) - h / 2 + 2), melt, Math.ceil(beside / 3), outward);
      const padBottom = Math.max(!cast ? above : Math.round(sh * Math.max(0.8, below + 0.08) + 4) + (beside ? 8 : 0), outward);
      const padTop = above + (roomX > 0 || roomY > 0 ? (GROW - ((Math.ceil(h) + above + padBottom) % GROW)) % GROW : 0);
      const spare = roomX > 0 && !fixedWidth ? (GROW_WIDE - ((Math.ceil(w) + 2 * padX) % GROW_WIDE)) % GROW_WIDE : 0;
      // 宿主被引擎施加 pull 拉伸时，对子 canvas 施加倒数缩放抵消拉伸，保持 WebGL 折射像素不失真
      const origin = `${padX + w / 2}px ${padTop + h / 2}px`;
      const undo = px === 1 && py === 1 ? '' : `${(1 / px).toFixed(6)} ${(1 / py).toFixed(6)}`;
      if (undo !== unstretched || (undo && origin !== unstretchedAt)) {
        canvas.style.transformOrigin = unstretchedAt = origin;
        canvas.style.scale = unstretched = undo;
      }
      const rect = host.getBoundingClientRect();
      const pc = clamp(press.x);
      const unit = sh / DESIGN_HEIGHT;
      const bevel = lerp(DESIGN_HEIGHT * 0.42, 62, pc);
      const radius = corner === null ? 999 : corner * (hy / (h / 2));
      const each = corners ? (corners.map(r => r * (hy / (h / 2))) as [number, number, number, number]) : undefined;
      const strength = Math.max(clamp(o?.light ?? 1, 0, 3), 1e-4);
      const bridge = h * 0.34 * py * smooth(0, 0.15, t) * (1 - smooth(0.8, 1, t));
      const dip = Math.hypot(hy * py, (pullDist * k * px) / 2) - hy * py;
      const droplets = !row
        ? undefined
        : buds.flatMap((b, i) => {
            const d = Math.min(budSprings[i]?.x ?? 0, 1 + BUD.overshoot);
            const size = lerp(BUD.seed, 1, smooth(0, Math.min(1, BUD.grown + i * BUD.grownStep), d));
            const x = lerp(lerp(buds[0]!.x, b.x, clamp(BUD.from)), b.x, d);
            ride(i, x - b.x, size, clamp(d));
            if (d <= 0.001) return [];
            const soft = sh * BUD.softness * smooth(0, 0.15, d) * (1 - smooth(0.8, 1, d));
            return [{ x, y: b.y, r: b.r * size, k: soft * (1 - 0.6 * closing) }];
          });

      const baseTint = darkGlass ? (o?.dark?.tint ?? props.tint) : props.tint;
      const effectiveTint = clear && subtle ? Math.min(0.92, baseTint + 0.14) : baseTint;
      const effectiveBlur = subtle ? Math.max(props.blur, 8) : props.blur;

      return {
        left: -padX - host.clientLeft,
        top: -padTop - host.clientTop,
        width: w + 2 * padX + spare,
        height: h + padTop + padBottom,
        unit,
        cx: padX + w / 2,
        cy: padTop + h / 2,
        hx: ((w / 2 - pullDist / 2) * k + grow * growX.x) * px,
        hy: hy * py,
        radius,
        corners: each,
        bodyX: (-pullDist / 2) * k * px,
        droplets,
        droplet:
          !row && t > 0.001
            ? {
                x: dropX * px,
                r: hy * py,
                k: lerp(bridge, Math.min(bridge, 4 * dip), closing),
              }
            : undefined,
        bevel: (corner === null ? bevel : Math.min(bevel, (radius / unit) * 1.2)) * Math.max(0.05, o?.bevel ?? 1),
        band: corner === null || hasDroplet ? undefined : bevel * 0.35 * Math.max(0.05, o?.bendDepth ?? 1),
        shadow: (0.12 * lerp(0.55, 1, pc) * Math.max(0, o?.shadow ?? 1)) / strength,
        shadowSoftness: 34 * lerp(0.6, 1, pc) * Math.max(0.05, o?.shadowSoftness ?? 1),
        shadowOffset: 22 * lerp(0.5, 1, pc) * Math.max(0, o?.shadowOffset ?? 1),
        shadowFlush: o?.shadowFlush,
        strength,
        tune: o && {
          rim: o.rim,
          rimWidth: o.rimWidth,
          fresnel: o.fresnel,
          inner: o.inner,
          reflection: o.reflection,
          caustic: o.caustic,
          mirror: subtle ? (o.mirror ?? 1) * 0.6 : o.mirror,
          bendCurve: o.bendCurve,
          bendDepth: o.bendDepth,
          saturation: subtle ? Math.min(o.saturation ?? 1.5, 1.3) : o.saturation,
          frostEdge: o.frostEdge,
        },
        color: mixRgb(color[0], color[1], colorT),
        border: border ? mixRgb(border[0], border[1], colorT) : undefined,
        borderAlpha: clear ? borderAlpha : undefined,
        borderWidth: clear ? o?.borderWidth : undefined,
        outline: clear && outline ? { ...outline, width: Math.max(0, o?.outlineWidth ?? 1) } : undefined,
        surface,
        edgeClear: 0.2,
        cursorLight: o?.cursorLight ?? true,
        pointerLight: true,
        reflection: !clear
          ? undefined
          : {
              height: sh,
              live: props.live,
              paint: (around, reachPx) => {
                const r = host.getBoundingClientRect();
                const box = {
                  left: r.left + (r.width - w) / 2 - padX,
                  top: r.top + (r.height - h) / 2 - padTop,
                  width: w + 2 * padX + spare,
                  height: h + padTop + padBottom,
                };
                drawAround(
                  around,
                  (props.backdrop ? host.closest(props.backdrop) : null) ?? document.body,
                  box,
                  reachPx,
                  {
                    skip: el => el === host || el.hasAttribute('data-glass-skip') || (!!props.except && el.matches(props.except)),
                    onStale: dirty,
                  }
                );
              },
            },
        refraction: clear
          ? {
              paint: back => {
                back.translate(padX, padTop);
                const fill = rgbCss(surface);
                const recoloured = fill !== page.fill;
                page.fill = fill;
                back.fillStyle = fill;
                back.fillRect(-padX, -padTop, w + 2 * padX + spare, h + padTop + padBottom);
                const rootEl = (props.backdrop ? host.closest(props.backdrop) : null) ?? document.body;
                const r = host.getBoundingClientRect();
                const lx = r.left + (r.width - w) / 2;
                const ly = r.top + (r.height - h) / 2;
                const targetCanvas = back.canvas;
                const key = `${targetCanvas.width}:${targetCanvas.height}:${Math.round(lx * 2)}:${Math.round(ly * 2)}:${Math.round(scrollX)}:${Math.round(scrollY)}`;
                const now = performance.now();
                if (!page.ctx) page.ctx = page.canvas.getContext('2d');
                const region = {
                  left: lx - padX,
                  top: ly - padTop,
                  right: lx + w + padX,
                  bottom: ly + h + padBottom,
                };
                const dx = lx - page.lx + scrollX - page.sx;
                const dy = ly - page.ly + scrollY - page.sy;
                // 判断既有 DOM 快照能否直接平移复用（rides / holds），或因内容变色、越界、过期、粘性元素重叠必须重新光栅化
                const touching = page.pinned.filter(el => {
                  const b = el.getBoundingClientRect();
                  return b.width > 0 && b.height > 0 && b.right > region.left && b.left < region.right && b.bottom > region.top && b.top < region.bottom;
                });
                const still =
                  scrollX === page.sx && scrollY === page.sy
                    ? touching.every(el => page.painted.includes(el))
                    : page.rigid &&
                      !touching.length &&
                      !page.pins.some(b => b.right > dx - padX && b.left < dx + w + padX && b.bottom > dy - padTop && b.top < dy + h + padBottom);
                const rides = !props.live && still && page.size === `${targetCanvas.width}:${targetCanvas.height}` && Math.abs(dx) < 0.05 && Math.abs(dy) < 0.05;
                const at = back.getTransform();
                const moved = key !== page.key;
                const holds =
                  !props.live &&
                  page.ex + page.ey > 0 &&
                  still &&
                  at.a === page.a &&
                  at.d === page.d &&
                  dx - padX > page.box.left - 0.05 &&
                  dy - padTop > page.box.top - 0.05 &&
                  dx + w + padX < page.box.right + 0.05 &&
                  dy + h + padBottom < page.box.bottom + 0.05;
                const byScroll = page.scrolled;
                page.scrolled = false;
                if (page.near !== view.near) {
                  page.near = view.near;
                  page.stale = true;
                }
                const aged = now - page.at > (props.live ? 12 : 120);
                const carried = rides && byScroll;
                const again = !!page.ctx && (page.stale || (holds ? recoloured : (moved && !rides) || (aged && !carried)));
                clearTimeout(page.timer);
                page.timer = 0;
                if (page.ctx && again) {
                  page.stale = false;
                  page.key = key;
                  page.at = now;
                  page.size = `${targetCanvas.width}:${targetCanvas.height}`;
                  page.lx = lx;
                  page.ly = ly;
                  page.sx = scrollX;
                  page.sy = scrollY;
                  const rx = props.live ? 0 : roomX;
                  const ry = props.live ? 0 : roomY;
                  const ex = Math.round(rx * at.a);
                  const ey = Math.round(ry * at.d);
                  page.ex = ex;
                  page.ey = ey;
                  page.a = at.a;
                  page.d = at.d;
                  page.e = at.e;
                  page.f = at.f;
                  page.box = { left: -padX - rx, top: -padTop - ry, right: w + padX + rx, bottom: h + padBottom + ry };
                  const reachBox = { left: region.left - rx, top: region.top - ry, right: region.right + rx, bottom: region.bottom + ry };
                  if (page.canvas.width !== targetCanvas.width + 2 * ex || page.canvas.height !== targetCanvas.height + 2 * ey) {
                    page.canvas.width = targetCanvas.width + 2 * ex;
                    page.canvas.height = targetCanvas.height + 2 * ey;
                  }
                  const pc2 = page.ctx;
                  pc2.setTransform(1, 0, 0, 1, 0, 0);
                  pc2.clearRect(0, 0, page.canvas.width, page.canvas.height);
                  pc2.setTransform(at.a, at.b, at.c, at.d, at.e + ex, at.f + ey);
                  const found = { pinned: [] as Element[], touched: false, loose: false };
                  drawDom(pc2, rootEl, {
                    origin: { left: lx, top: ly },
                    region: reachBox,
                    pinnedIn: region,
                    skip: el => el === host || el.hasAttribute('data-glass-skip') || !!view.near?.includes(el) || (!!props.except && el.matches(props.except)),
                    onStale: () => {
                      page.stale = true;
                      view.dirty = true;
                      engine.wake();
                    },
                    found,
                  });
                  page.pinned = found.pinned;
                  page.rigid = !found.loose;
                  page.painted = [];
                  page.pins = [];
                  for (const el of found.touched ? found.pinned : []) {
                    const b = el.getBoundingClientRect();
                    if (!(b.width > 0 && b.height > 0 && b.right > region.left && b.left < region.right && b.bottom > region.top && b.top < region.bottom)) continue;
                    page.painted.push(el);
                    page.pins.push({ left: b.left - lx, top: b.top - ly, right: b.right - lx, bottom: b.bottom - ly });
                  }
                }
                back.save();
                back.setTransform(1, 0, 0, 1, 0, 0);
                const kept = holds && !again;
                const ox = kept ? -Math.round(page.ex + page.a * dx + page.e - at.e) : -page.ex;
                const oy = kept ? -Math.round(page.ey + page.d * dy + page.f - at.f) : -page.ey;
                back.drawImage(page.canvas, ox, oy);
                back.restore();
                // 若本次复用了平移缓存，在滚动/移动彻底停稳后排队执行一次全量精准重绘
                if (kept ? !rides || (!byScroll && now - page.at > SETTLE.after) : carried && aged && !again) {
                  whenSettled(
                    timer => {
                      page.timer = timer;
                    },
                    () => {
                      page.stale = true;
                      view.repaint = true;
                      engine.wake();
                    }
                  );
                }
                const read = `${targetCanvas.width}:${targetCanvas.height}:${ox}:${oy}`;
                const shifted = read !== page.read;
                page.read = read;
                if (kept && shifted) movedAt = now;
                return again || recoloured || shifted;
              },
              refract: lerp(44, 37, pc) * Math.max(0, o?.refraction ?? 1) * refractionFactor,
              magnify: Math.max(0, o?.magnify ?? 0),
              dispersion: Math.max(0, o?.dispersion ?? 0.12) * dispersionFactor,
              blurCenter: Math.max(0, o?.clearBlur ?? 0.35),
              blurEdge: Math.max(0, o?.clearBlurEdge ?? 2.2),
              frost: clamp(effectiveTint),
              blur: effectiveBlur,
              blurMix: o?.frostMix,
              radial: o?.bendMode === 'radial' ? 0.065 * Math.max(0, o?.refraction ?? 1) * refractionFactor : undefined,
              bezel,
            }
          : undefined,
        screenX: rect.left + rect.width / 2,
        screenY: rect.top + rect.height / 2,
        scale: rect.width / Math.max(w * px, 1e-3),
      };
    },
    drawn: () => {
      if (ready) return;
      ready = true;
      host.dataset.glassReady = '';
    },
    lost: () => {
      ready = false;
      delete host.dataset.glassReady;
      view.grow = 1;
    },
  };

  const isDisabled = () => host.matches(":disabled, [aria-disabled='true']");
  const dirty = () => {
    view.dirty = true;
    engine.wake();
  };
  pokeFn = dirty;
  nodFn = () => {
    if (!props.swell || host.matches(':disabled')) return;
    if (hasDroplet && props.droplet === 'merged' && drop.x >= NOD_AT) nodDue = true;
    else playNod();
    dirty();
  };

  const onDown = () => {
    if (!props.swell || isDisabled()) return;
    pressed = true;
    engine.wake();
  };
  const onUp = () => {
    pressed = false;
    engine.wake();
  };
  const onEnter = (e: PointerEvent) => {
    if (!props.swell || e.pointerType !== 'mouse' || isDisabled()) return;
    hovered = true;
    dirty();
  };
  const onLeave = () => {
    pressed = false;
    hovered = false;
    dirty();
  };

  const targetEl: HTMLElement = (props.trigger ? host.closest<HTMLElement>(props.trigger) : null) ?? host;
  if (targetEl !== host) view.pressArea = targetEl;
  targetEl.addEventListener('pointerdown', onDown);
  targetEl.addEventListener('pointerup', onUp);
  targetEl.addEventListener('pointercancel', onUp);
  targetEl.addEventListener('pointerenter', onEnter);
  targetEl.addEventListener('pointerleave', onLeave);

  const io = new IntersectionObserver(([entry]) => {
    view.visible = !!entry?.isIntersecting;
    dirty();
  });
  io.observe(host);
  const ro = new ResizeObserver(dirty);
  ro.observe(host);
  host.addEventListener('glass-measure', dirty);

  const mo = new MutationObserver(dirty);
  mo.observe(host, {
    childList: true,
    attributes: true,
    attributeFilter: ['class', 'disabled', 'aria-pressed', 'aria-checked', 'aria-selected', 'aria-expanded', 'data-state'],
  });

  const htmlMo = new MutationObserver(() => {
    page.stale = true;
    dirty();
  });
  htmlMo.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'data-glass-intensity'],
  });

  // 捕获阶段监听全页滚动：仅当滚动容器包含宿主或与当前玻璃画布相交时才触发重绘，避免无关列表滚动造成浪费
  const onScroll = (e: Event) => {
    const box = e.target instanceof Element ? e.target : null;
    if (!box) page.scrolled = true;
    else if (box.contains(host)) page.stale = true;
    else {
      const a = box.getBoundingClientRect();
      const b = canvas.getBoundingClientRect();
      if (!(a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom)) return;
    }
    view.repaint = true;
    engine.wake();
  };
  if (clear) window.addEventListener('scroll', onScroll, { passive: true, capture: true });

  engine.add(view);

  cleanupFn = () => {
    engine.remove(view);
    clearTimeout(page.timer);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    io.disconnect();
    ro.disconnect();
    host.removeEventListener('glass-measure', dirty);
    mo.disconnect();
    htmlMo.disconnect();
    window.removeEventListener('scroll', onScroll, { capture: true });
    targetEl.removeEventListener('pointerdown', onDown);
    targetEl.removeEventListener('pointerup', onUp);
    targetEl.removeEventListener('pointercancel', onUp);
    targetEl.removeEventListener('pointerenter', onEnter);
    targetEl.removeEventListener('pointerleave', onLeave);
    delete host.dataset.glassReady;
    delete host.dataset.glassTone;
    host.style.removeProperty('--glass-bend');
    for (const b of buds) {
      for (const name of ['--glass-drop-x', '--glass-drop-size', '--glass-drop-out']) {
        b.el.style.removeProperty(name);
      }
    }
    canvas.style.scale = '';
  };
}

let rtMedia: MediaQueryList | null = null;
const onRtChange = () => mountLayer();

onMounted(() => {
  mountLayer();
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    rtMedia = window.matchMedia('(prefers-reduced-transparency: reduce)');
    rtMedia.addEventListener('change', onRtChange);
  }
});

// 结构/交互模式级 props 变更时重建整套视图与监听器
watch(
  () => [props.material, props.backdrop, props.live, props.slack, props.except, props.trigger, props.disabled, props.swell, props.pull],
  () => mountLayer(),
  { flush: 'post' }
);

// 纯光学参数变更仅标脏重绘，免去重建观察器的开销
watch(
  () => [props.tint, props.blur, props.optics, props.restHeight],
  () => pokeFn?.(),
  { flush: 'post', deep: true }
);

// 液滴在 merged / apart 之间切换时触发一次微点头冲量增强液体凝聚手感
watch(
  () => props.droplet,
  next => {
    const prev = lastDroplet;
    lastDroplet = next;
    if (prev !== next && prev !== 'none' && next !== 'none') nodFn?.();
    pokeFn?.();
  },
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
    style="position: absolute; z-index: -1; max-width: none; pointer-events: none; width: 0; height: 0"
  />
</template>
