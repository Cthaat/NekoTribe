<!--
  液态玻璃滑动确认控件（LiquidGlassSlideToConfirm）：
  - 实现 `idle -> pending -> success` 完整确认状态机（失败自动回弹、成功后可按 `resetAfter` 自动复位，并暴露 `reset`/`state`）。
  - 支持指针拖拽（含 `FLICK` 甩动速度判定）、键盘步进（方向键/PageUp/Down/Home/End）及空格/回车长按蓄力，闲置时周期性轻推滑块提示操作。
  - 物理与视觉管线：通过多组弹簧驱动轨道高斯鼓包（`bed.clipPath`）、流体拉丝细腰填充（`fillEl.clipPath`）、圆盘挤压拉伸、箭头到对勾矢量形变（`markPath`）与流光微光带；支持 WebGL2 玻璃折射透镜并在引擎不可用或丢失上下文时自动降级到独立 `requestAnimationFrame` 循环。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import {
  SPRINGS,
  clamp,
  getGlassEngine,
  lerp,
  mixRgb,
  smooth,
  stepSpring,
  surfaceColorOf,
  type GlassView,
  type Rgb,
  type Spring,
} from '@/lib/liquid-glass/engine';
import { drawAround, drawDom } from '@/lib/liquid-glass/dom-snapshot';
import { prefersReducedTransparency } from '@/lib/liquid-glass/constants';

/** 滑动确认控件运行状态：待操作、异步提交中、已确认成功。 */
export type LiquidGlassSlideState = 'idle' | 'pending' | 'success';
/** 滑动确认控件预设尺寸档位。 */
export type LiquidGlassSlideSize = 'sm' | 'md' | 'lg' | 'xl';

const props = withDefaults(
  defineProps<{
    label: string;
    onConfirm?: () => unknown;
    pendingLabel?: string;
    successLabel?: string;
    errorLabel?: string;
    threshold?: number;
    resetAfter?: number;
    hint?: boolean;
    shimmer?: boolean;
    size?: LiquidGlassSlideSize;
    fillClassName?: string;
    fill?: boolean;
    mirror?: boolean;
    disabled?: boolean;
  }>(),
  {
    onConfirm: undefined,
    pendingLabel: undefined,
    successLabel: undefined,
    errorLabel: undefined,
    threshold: 0.9,
    resetAfter: 1600,
    hint: true,
    shimmer: true,
    size: 'md',
    fillClassName: 'bg-primary text-primary-foreground',
    fill: true,
    mirror: true,
    disabled: false,
  }
);

const emit = defineEmits<{
  (e: 'confirm'): void;
  (e: 'error', error: unknown): void;
}>();

// 光学单位、甩动阈值、流体拉丝细腰、高斯膜鼓包、两端橡胶阻尼、收拢/溶解/对勾形变等全套弹簧与物理常量
const OPTION_UNITS = 80;
const FLICK = { speed: 0.6, from: 0.5, window: 80 };
const OPTICS = (OPTION_UNITS * 1.35) / 120;
const SWELL = 0.12;
const STRETCH_W = 0.2;
const STRETCH_H = 0.12;
const TAIL = { omega: 17, zeta: 0.8 };
const NECK_SLOPE = 0.2;
const NECK_PINCH = 0.74;
const BULGE = 0.043;
const BULGE_REACH = 1.35;
const BULGE_SPEED = 0.8;
const MEMBRANE = { omega: 24, zeta: 0.32 };
const RUBBER_TRACK = 0.78;
const OVERFLOW = 16;
const WALL_GIVE = 0.75;
const SQUASH_RATE = 1.15;
const SQUASH = 0.2;
const SQUASH_TALL = 0.6;
const FILL_BULGE = 0.8;
const FILL_SHOWN = 6;
const REST = 'inset(8px 0 round 999px)';
const HOLD_SECONDS = 0.9;
const HINT_EVERY = 4200;
const SHIMMER = { seconds: 2, spread: 2, reach: 75 };
const SPIN_AT = 0.6;
const SPIN = { omega: 18, zeta: 1 };
const DISSOLVE = { omega: 40, zeta: 1 };
const MORPH = { omega: 20, zeta: 1 };
const REFORM = 0.75;
const REOPEN = 0.09;
const POP = 0.12;
const POP_KICK_X = 29;
const POP_KICK_Y = 18.7;
const DRAWN = 0.99;
const DRAW = { omega: 13.4, zeta: 1 };
const HOME = { omega: 22, zeta: 0.75 };

// 滑块图标从右箭头（CHEVRON）线性插值变形为对勾（CHECK）的 SVG 折线顶点
const CHEVRON = [9.5, 5.5, 16, 12, 9.5, 18.5];
const CHECK = [4.5, 12.75, 10.5, 18.75, 19.5, 5.25];
/** 按插值进度 `k`（0~1）生成从右箭头过渡到对勾的 SVG path 指令。 */
const markPath = (k: number) => {
  const p = CHEVRON.map((from, i) => +lerp(from!, CHECK[i]!, k).toFixed(2));
  return `M${p[0]} ${p[1]}L${p[2]} ${p[3]}L${p[4]} ${p[5]}`;
};

// 各尺寸档位下轨道、滑块、填充层及文案区域的布局类映射
const sizeMap: Record<LiquidGlassSlideSize, { host: string; thumb: string; fill: string; label: string; copy: string }> = {
  sm: { host: 'h-10 text-[13px] [&_svg]:size-4', thumb: 'size-8', fill: 'h-12 w-8', label: 'left-10', copy: 'left-9 h-10' },
  md: { host: 'h-12 text-sm [&_svg]:size-[18px]', thumb: 'size-10', fill: 'h-14 w-10', label: 'left-12', copy: 'left-11 h-12' },
  lg: { host: 'h-14 text-[15px] [&_svg]:size-5', thumb: 'size-12', fill: 'h-16 w-12', label: 'left-14', copy: 'left-[52px] h-14' },
  xl: { host: 'h-24 text-[20px] [&_svg]:size-8', thumb: 'size-[88px]', fill: 'h-[104px] w-[88px]', label: 'left-24', copy: 'left-[92px] h-24' },
};

const s = computed(() => sizeMap[props.size]);
const slideState = ref<LiquidGlassSlideState>('idle');
const failed = ref(false);
const touched = ref(false);
const lastStatus = ref('');
const rootRef = ref<HTMLElement | null>(null);
const canvasRef = ref<HTMLCanvasElement | null>(null);

const text = computed(() => (failed.value ? (props.errorLabel ?? props.label) : props.label));
const shimmers = computed(() => props.shimmer && !failed.value && !props.disabled);
const statusText = computed(() =>
  slideState.value === 'pending' ? (props.pendingLabel ?? '') : slideState.value === 'success' ? (props.successLabel ?? '') : ''
);
watch(statusText, val => {
  if (val) lastStatus.value = val;
});

// 按标签字数动态计算流光渐变遮罩宽度，保持视觉扫光比例均衡
const bandStyle = computed(() => {
  const letters = Math.max(1, text.value.length);
  const mask = `linear-gradient(90deg,#0000,#000,#0000) center / ${2 * SHIMMER.spread * letters}px 100% no-repeat`;
  return { mask, WebkitMask: mask };
});

// alive 防止组件卸载后异步 onConfirm 完成仍改写响应式状态
let alive = true;
let resetTimer = 0;
let controller: { unlock: () => void; wake: () => void } | null = null;
let cleanupFn: (() => void) | null = null;

/** 回退至待滑动状态，可选标记失败态以展示 errorLabel，并通知动画控制器解锁展开轨道。 */
function toIdle(didFail: boolean): void {
  slideState.value = 'idle';
  failed.value = didFail;
  controller?.unlock();
}

/** 供父组件手动调用的复位方法：取消自动复位定时器并清除失败态。 */
function reset(): void {
  clearTimeout(resetTimer);
  toIdle(false);
}

defineExpose({ reset, state: slideState });

/** 执行确认流程：切入 pending 态、派发 confirm 事件、等待异步 `onConfirm` 回调并流转至 success 或失败回退。 */
async function runConfirm(): Promise<void> {
  touched.value = true;
  failed.value = false;
  slideState.value = 'pending';
  emit('confirm');
  try {
    if (props.onConfirm) {
      await props.onConfirm();
    }
    if (alive) slideState.value = 'success';
  } catch (error) {
    if (alive) toIdle(true);
    emit('error', error);
  }
}

// 确认成功后若配置了正数 resetAfter，则在指定毫秒后自动复位以便再次操作
watch(
  () => [slideState.value, props.resetAfter] as const,
  ([st, after]) => {
    clearTimeout(resetTimer);
    if (st === 'success' && after > 0) {
      resetTimer = window.setTimeout(() => toIdle(false), after);
    }
  }
);

watch([slideState, shimmers], () => controller?.wake(), { flush: 'post' });

onMounted(() => {
  alive = true;
  const root = rootRef.value;
  const canvas = canvasRef.value;
  const ctx = canvas?.getContext('2d');
  if (!root || !canvas || !ctx) return;

  const part = (name: string) => root.querySelector<HTMLElement>(`[data-glass-slide="${name}"]`);
  const track = part('track');
  const bed = part('bed');
  const label = part('label');
  const fillEl = part('fill');
  const copy = part('copy');
  const status = part('status');
  const thumb = part('thumb');
  const disc = part('disc');
  const done = part('done');
  const mark = part('mark');
  const spinner = part('spinner');
  const check = part('check');
  if (!track || !bed || !label || !fillEl || !copy || !status || !thumb || !disc || !done || !mark || !spinner || !check) return;

  const ink = mark.querySelector('[data-glass-slide="ink"]');
  const checkPath = check.querySelector('path');
  let engine = props.disabled || prefersReducedTransparency() ? null : getGlassEngine();
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');

  let W = 0;
  let h = 0;
  let d = 0;
  let pad = 0;
  let travel = 1;
  let color: Rgb = [1, 1, 1];
  let fillColor: Rgb = [0.2, 0.57, 1];
  let surface: Rgb = [1, 1, 1];
  let input: 'none' | 'drag' | 'hold' | 'keys' = 'none';
  let locked = slideState.value !== 'idle';
  let arrived = locked;
  let reopening = false;
  let dragGoal = 0;
  let grab = 0;
  let finger = -1;
  let trail: { x: number; t: number }[] = [];
  let hold = 0;
  let keyValue = 0;
  let nudged = false;
  let lensOn = false;
  let valueNow = '';
  const x: Spring = { x: 0, v: 0 };
  const tail: Spring = { x: 0, v: 0 };
  let stretchX = 1;
  let stretchY = 1;
  let shown = 0;
  const swell: Spring = { x: 0, v: 0 };
  let margin = 8;
  let rim = 8;
  let shaped = false;
  let fillVeil = '';
  let homing = false;
  let bulged = false;
  const press: Spring = { x: 0, v: 0 };
  const collapse: Spring = { x: locked ? 1 : 0, v: 0 };
  const spin: Spring = { x: 0, v: 0 };
  const dissolve: Spring = { x: 0, v: 0 };
  const morph: Spring = { x: 0, v: 0 };
  const swap: Spring = { x: 0, v: 0 };
  const popX: Spring = { x: 0, v: 0 };
  const popY: Spring = { x: 0, v: 0 };
  let greeted = slideState.value === 'success';
  let marks = '';
  let faded = false;
  let shimmering = false;
  let bands: Animation[] = [];

  // 驱动文字扫光带与内部文字反向等速平移（形成遮罩滑过静止文字的流光视觉）
  const syncShimmer = () => {
    const band = part('band');
    const lit = band?.firstElementChild;
    const on = !!band && !!lit && shimmers.value && view.visible && !faded && !reduced.matches;
    if (on === shimmering) return;
    shimmering = on;
    bands.forEach(one => one.cancel());
    bands = [];
    if (!on || !band || !lit) return;
    const to = `translateX(${SHIMMER.reach}%)`;
    const from = `translateX(${-SHIMMER.reach}%)`;
    const timing = { duration: SHIMMER.seconds * 1000, iterations: Infinity };
    bands = [band.animate({ transform: [from, to] }, timing), lit.animate({ transform: [to, from] }, timing)];
  };

  let scratch: HTMLCanvasElement | null = null;
  let litPicture: HTMLCanvasElement | null = null;
  let litKey = '';
  const forgetLit = () => {
    litKey = '';
  };

  // 将流光高亮文字合成到 WebGL 折射底图：复用离屏字形缓存并用线性渐变遮罩模拟实时扫光位置
  const paintBand = (back: CanvasRenderingContext2D, origin: DOMRect) => {
    const band = shimmering ? part('band') : null;
    const lit = band?.firstElementChild;
    if (!band || !lit) return;
    const at = lit.getBoundingClientRect();
    const lane = band.getBoundingClientRect();
    const wide = Math.ceil(at.width);
    const tall = Math.ceil(at.height);
    const pen = (scratch ??= document.createElement('canvas')).getContext('2d');
    const inkCtx = (litPicture ??= document.createElement('canvas')).getContext('2d');
    if (!pen || !inkCtx || !wide || !tall) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    scratch.width = Math.ceil(wide * dpr);
    scratch.height = Math.ceil(tall * dpr);
    const look = getComputedStyle(lit);
    const key = `${wide}|${tall}|${dpr}|${lit.textContent}|${look.color}|${look.font}|${look.letterSpacing}|${look.textTransform}|${look.direction}|${document.documentElement.lang}`;
    if (key !== litKey) {
      litKey = key;
      litPicture.width = scratch.width;
      litPicture.height = scratch.height;
      inkCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawDom(inkCtx, lit, { origin: at });
    }
    pen.drawImage(litPicture, 0, 0);
    pen.setTransform(dpr, 0, 0, dpr, 0, 0);
    const mid = lane.left + lane.width / 2 - at.left;
    const half = SHIMMER.spread * (lit.textContent ?? '').length;
    const light = pen.createLinearGradient(mid - half, 0, mid + half, 0);
    light.addColorStop(0, 'rgba(0,0,0,0)');
    light.addColorStop(0.5, '#000');
    light.addColorStop(1, 'rgba(0,0,0,0)');
    pen.globalCompositeOperation = 'destination-in';
    pen.fillStyle = light;
    pen.fillRect(0, 0, wide, tall);
    back.save();
    if (fillVeil !== 'hidden') {
      const ahead = fillEl.getBoundingClientRect().right - origin.left;
      back.beginPath();
      back.rect(ahead, -1e4, 2e4, 2e4);
      back.clip();
    }
    back.globalAlpha = Number(label.style.opacity || 1);
    back.drawImage(scratch, at.left - origin.left, at.top - origin.top, wide, tall);
    back.restore();
  };

  const measure = () => {
    W = root.offsetWidth;
    h = root.offsetHeight;
    d = thumb.offsetWidth;
    pad = (h - d) / 2;
    travel = Math.max(1, W - h);
    margin = Math.max(0, -bed.offsetTop);
    rim = Math.max(0, pad - fillEl.offsetTop);
    root.style.setProperty('--glass-slide-ink', getComputedStyle(fillEl).color);
    copy.style.width = `${W - h}px`;
    if (arrived && input === 'none') x.x = tail.x = travel;
    if (engine) {
      const c = engine.resolveColor(getComputedStyle(disc).backgroundColor);
      color = [c[0], c[1], c[2]];
      const f = engine.resolveColor(getComputedStyle(done).backgroundColor);
      fillColor = [f[0], f[1], f[2]];
      const pageColor = engine.resolveColor(surfaceColorOf(root.parentElement));
      surface = [pageColor[0], pageColor[1], pageColor[2]];
    }
  };

  // 将当前帧所有弹簧状态写入 DOM：含圆盘挤压拉伸、拉丝细腰填充 clipPath、轨道高斯膜鼓包及确认态图标过渡
  const write = () => {
    const p = clamp(x.x / travel);
    const c = clamp(collapse.x);
    const off = c * travel;
    const r = d / 2;
    const push = input === 'drag' ? 0 : Math.max(0, -x.x);
    const squash = Math.min(SQUASH, (SQUASH_RATE * push) / Math.max(d, 1));
    const at = Math.max(x.x, -(pad + r * squash));
    shown = at;
    const back = Math.min(0, shown + r * squash);
    const tailAt = Math.max(0, tail.x - off - back);
    const headAt = Math.max(0, shown - off - back);
    const gap = headAt - tailAt;
    const shift = 12 * p;
    const speed = clamp(Math.abs(x.v) / (22 * Math.max(d, 1)));
    const lead = Math.min(OVERFLOW, WALL_GIVE * Math.min(pad, Math.max(0, -at)));
    const stretch = Math.min(OVERFLOW, RUBBER_TRACK * Math.max(0, at - travel));
    stretchX = (1 + STRETCH_W * speed) * (1 - squash) * (1 + POP * popX.x);
    stretchY = (1 - STRETCH_H * speed) * (1 + SQUASH_TALL * squash) * (1 + POP * popY.x);
    disc.style.scale =
      Math.abs(stretchX - 1) > 0.004 || Math.abs(stretchY - 1) > 0.004
        ? `${stretchX.toFixed(3)} ${stretchY.toFixed(3)}`
        : '';
    const fade = String(+((1 - 0.7 * p) * (1 - smooth(0, 1 / 3, c))).toFixed(3));
    const amp = Math.max(0, swell.x) * BULGE * h * (1 + BULGE_SPEED * speed);
    const reach = (BULGE_REACH * d) / 2;
    thumb.style.translate = `${shown.toFixed(2)}px`;
    track.style.left = `${(off - lead).toFixed(2)}px`;
    track.style.right = `${(-stretch).toFixed(2)}px`;
    fillEl.style.translate = `${(off + back).toFixed(2)}px`;
    fillEl.style.width = `${(Math.max(tailAt, headAt) + d).toFixed(2)}px`;

    // 根据尾部追随弹簧（tail）与滑块头（headAt）的间距绘制流体细腰贝塞尔路径及顶部膜隆起
    const lift = amp * FILL_BULGE;
    if (r > 1 && (gap > 0.5 || lift > 0.02)) {
      const a = tailAt + r;
      const b = headAt + r;
      const rise = (pos: number) => lift * Math.exp(-(((pos - b) / Math.max(reach, 1)) ** 2));
      const steps = Math.max(1, Math.round((a - r) / 6));
      let upper = '';
      let lower = '';
      for (let i = 0; i <= steps; i++) {
        const pos = r + ((a - r) * i) / steps;
        const up = rise(pos);
        upper += `L${pos.toFixed(1)} ${(rim - up).toFixed(2)}`;
        lower = `L${pos.toFixed(1)} ${(rim + d + up).toFixed(2)}${lower}`;
      }
      let end = a;
      let over = '';
      let under = '';
      if (gap > 0.5) {
        const waist = Math.min(NECK_SLOPE * gap, NECK_PINCH * r);
        const mid = (a + gap / 2).toFixed(1);
        const top = (rim + waist).toFixed(2);
        const low = (rim + d - waist).toFixed(2);
        over = `C${mid} ${top} ${mid} ${top} ${b.toFixed(1)} ${(rim - rise(b)).toFixed(2)}`;
        under = `C${mid} ${low} ${mid} ${low} ${a.toFixed(1)} ${(rim + d + rise(a)).toFixed(2)}`;
        end = b;
      }
      const first = rise(r);
      const last = rise(end);
      const cap = (by: number) => `A${r} ${(r + by).toFixed(2)} 0 0 1 `;
      fillEl.style.clipPath = `path('M${r} ${(rim - first).toFixed(2)}${upper}${over}${cap(last)}${end.toFixed(1)} ${(rim + d + last).toFixed(2)}${under}${lower}${cap(first)}${r} ${(rim - first).toFixed(2)}Z')`;
      shaped = true;
    } else if (shaped) {
      fillEl.style.clipPath = REST;
      shaped = false;
    }

    const out = Math.max(tailAt, headAt) - 0.5;
    const show = props.fill ? lerp(lensOn ? clamp(press.x) : 0, 1, clamp(out / FILL_SHOWN)) : 0;
    const veil = show < 0.01 ? 'hidden' : show > 0.99 ? '' : String(+show.toFixed(3));
    if (veil !== fillVeil) {
      fillVeil = veil;
      fillEl.style.visibility = veil === 'hidden' ? 'hidden' : '';
      fillEl.style.opacity = veil === 'hidden' ? '' : veil;
    }

    // 在轨道背景层生成随滑块中心移动的高斯鼓包轮廓，模拟液体撑起弹性膜的效果
    const width = W - off + lead + stretch;
    if (amp > 0.02 && width - h > 1 && h > 2) {
      const R = h / 2;
      const centre = pad + shown + d / 2 - off + lead;
      const rise = (pos: number) => amp * Math.exp(-(((pos - centre) / Math.max(reach, 1)) ** 2));
      const steps = Math.max(2, Math.round((width - h) / 6));
      let upper = '';
      let lower = '';
      for (let i = 0; i <= steps; i++) {
        const pos = R + ((width - h) * i) / steps;
        const up = rise(pos);
        upper += `L${pos.toFixed(1)} ${(margin - up).toFixed(2)}`;
        lower = `L${pos.toFixed(1)} ${(margin + h + up).toFixed(2)}${lower}`;
      }
      const start = rise(R);
      const end = rise(width - R);
      const cap = (by: number) => `A${R} ${(R + by).toFixed(2)} 0 0 1 `;
      bed.style.clipPath = `path('M${R} ${(margin - start).toFixed(2)}${upper}${cap(end)}${(width - R).toFixed(1)} ${(margin + h + end).toFixed(2)}${lower}${cap(start)}${R} ${(margin - start).toFixed(2)}Z')`;
      bulged = true;
    } else if (bulged) {
      bed.style.clipPath = REST;
      bulged = false;
    }

    label.style.translate = `${shift.toFixed(2)}px`;
    label.style.opacity = fade;
    faded = +fade < 0.01;
    copy.style.translate = `${(shift - off - back).toFixed(2)}px`;
    copy.style.opacity = fade;
    status.style.opacity = String(+smooth(0.5, 1, c).toFixed(3));

    const sp = +clamp(spin.x).toFixed(3);
    const u = +clamp(dissolve.x).toFixed(3);
    const k = +clamp(morph.x).toFixed(3);
    const v = +clamp(swap.x).toFixed(3);
    const next = `${sp} ${u} ${k} ${v} ${lensOn}`;
    if (next !== marks) {
      marks = next;
      done.style.opacity = lensOn ? '0' : String(+Math.sqrt(u).toFixed(3));
      bed.style.opacity = u > 0 ? String(+(1 - u).toFixed(3)) : '';
      disc.style.opacity = u > 0 && !lensOn ? String(+(1 - u).toFixed(3)) : '';
      mark.style.opacity = String(+((1 - sp) * (1 - v)).toFixed(3));
      spinner.style.opacity = String(sp);
      check.style.opacity = String(+((1 - sp) * v).toFixed(3));
      if (ink && checkPath) {
        const dStr = markPath(k);
        ink.setAttribute('d', dStr);
        checkPath.setAttribute('d', dStr);
      }
    }
    const now = String(Math.round(p * 100));
    if (now !== valueNow) root.setAttribute('aria-valuenow', (valueNow = now));
  };

  const stopLens = () => {
    if (!lensOn) return;
    lensOn = false;
    press.x = press.v = 0;
    delete root.dataset.glassMoving;
    delete root.dataset.glassTraveling;
    view.dirty = true;
  };
  const startLens = () => {
    if (lensOn || !engine || !view.visible || reduced.matches) return;
    measure();
    lensOn = true;
  };
  const commit = () => {
    locked = true;
    input = 'none';
    root.style.cursor = '';
  };

  // 单帧物理步进：统一更新滑块位移、液滴追尾、轨道收拢、加载转圈、箭头变形与成功弹跳，返回是否仍需下一帧
  const tick = (dt: number, still: boolean) => {
    let goal = locked ? travel : 0;
    if (input === 'drag') {
      goal = dragGoal < 0 ? (pad * dragGoal) / (d / 2 - dragGoal) : Math.min(dragGoal, travel);
    } else if (input === 'keys') {
      goal = keyValue * travel;
    } else if (input === 'hold') {
      hold = still ? 1 : Math.min(1, hold + dt / HOLD_SECONDS);
      goal = hold * travel;
      if (hold >= 1) commit();
    }
    let moving = false;
    if (still) {
      x.x = tail.x = goal;
      x.v = tail.v = swell.x = swell.v = 0;
      stopLens();
    } else {
      const following = input === 'drag' || input === 'hold';
      if (input !== 'none') homing = false;
      const a = stepSpring(x, goal, following ? SPRINGS.drag : homing ? HOME : SPRINGS.slide, dt);
      if (!a) homing = false;
      const open = lensOn && (following || Math.abs(x.x - goal) > d * 0.06);
      const b = lensOn && stepSpring(press, open ? 1 : 0, SPRINGS.press, dt);
      if (lensOn) {
        const landing = locked && input === 'none' && !props.fill && press.x > 0.5;
        if (!open && !landing) delete root.dataset.glassTraveling;
        else if ('glassMoving' in root.dataset) root.dataset.glassTraveling = '';
      }
      const c = stepSpring(tail, x.x, TAIL, dt);
      const e = stepSpring(swell, following ? 1 : 0, MEMBRANE, dt);
      moving = a || b || c || e;
    }
    // 滑块抵达终点阈值（误差 <= 0.06d）后触发确认回调并进入轨道收拢阶段
    if (locked && !arrived && !reopening && Math.abs(x.x - travel) <= d * 0.06) {
      arrived = true;
      nudged = true;
      void runConfirm();
    }
    const target = arrived ? 1 : 0;
    let closing = false;
    if (still) {
      collapse.x = target;
      collapse.v = 0;
    } else {
      closing = stepSpring(collapse, target, DRAW, dt);
    }
    let freed = false;
    if (reopening && collapse.x <= REOPEN) {
      reopening = locked = false;
      freed = homing = true;
    }
    const now = slideState.value;
    const confirmed = now === 'success' && input === 'none' && collapse.x > DRAWN;
    if (confirmed && !greeted && !still) {
      popX.v += POP_KICK_X;
      popY.v += POP_KICK_Y;
      engine?.light(view, { on: disc, press: true, brief: true });
    }
    greeted = confirmed;
    const spinGoal = now === 'pending' && collapse.x > SPIN_AT ? 1 : 0;
    const dissolveGoal = confirmed || (now !== 'success' && dissolve.x > 0.5 && collapse.x > REFORM) ? 1 : 0;
    const morphGoal = confirmed ? 1 : 0;
    let marking = false;
    if (still) {
      spin.x = spinGoal;
      dissolve.x = swap.x = dissolveGoal;
      morph.x = morphGoal;
      popX.x = popY.x = 0;
      spin.v = dissolve.v = morph.v = swap.v = popX.v = popY.v = 0;
    } else {
      const a = stepSpring(spin, spinGoal, spinGoal ? SPIN : DISSOLVE, dt);
      const b = stepSpring(dissolve, dissolveGoal, DISSOLVE, dt);
      const c = stepSpring(morph, morphGoal, MORPH, dt);
      const e = stepSpring(swap, dissolveGoal, DISSOLVE, dt);
      const f = stepSpring(popX, 0, SPRINGS.hoverX, dt);
      const g = stepSpring(popY, 0, SPRINGS.hoverY, dt);
      marking = a || b || c || e || f || g;
    }
    write();
    syncShimmer();
    const glinting = shimmering && lensOn && press.x > 0.05;
    return moving || closing || marking || freed || glinting || (input === 'hold' && !still);
  };

  // 双通道驱动唤醒：有 WebGL 引擎时交由引擎合批调度，否则使用本地 rAF 循环保持弹簧动画可用
  let raf = 0;
  let last = 0;
  const loop = (now: number) => {
    raf = 0;
    const dt = last ? Math.min((now - last) / 1000, 1 / 30) : 1 / 60;
    last = now;
    if (tick(dt, reduced.matches)) raf = requestAnimationFrame(loop);
    else last = 0;
  };
  const wake = () => {
    if (engine) engine.wake();
    else if (!raf) raf = requestAnimationFrame(loop);
  };

  const view: GlassView = {
    canvas,
    ctx,
    dirty: false,
    visible: false,
    step: tick,
    lens: refresh => {
      if (!lensOn || !engine) return null;
      if (refresh) {
        measure();
        forgetLit();
      }
      const p = clamp(press.x, -0.12, 1.15);
      const pc = clamp(press.x);
      const frost = 1 - pc;
      const spill = slideState.value !== 'idle' ? 72 : 0;
      const padX = Math.round(d * 0.75 + 12) + OVERFLOW + spill;
      const padTop = Math.round(d * 0.3 + 6) + spill;
      const padBottom = Math.round(d * 1.1 + 8) + spill;
      const box = root.getBoundingClientRect();
      const cx = pad + shown + d / 2;
      const gl = engine;
      return {
        left: -padX,
        top: -padTop,
        width: W + 2 * padX,
        height: h + padTop + padBottom,
        unit: d / OPTION_UNITS,
        cx: padX + cx,
        cy: padTop + h / 2,
        hx: (d / 2) * (1 + SWELL * p) * stretchX,
        hy: (d / 2) * (1 + SWELL * p) * stretchY,
        radius: 999,
        bodyX: 0,
        bevel: lerp(OPTION_UNITS * 0.42, 62 * OPTICS, pc),
        shadow: 0.12 * lerp(0.55, 1, pc),
        shadowSoftness: 34 * OPTICS * lerp(0.6, 1, pc),
        shadowOffset: 22 * OPTICS * lerp(0.5, 1, pc),
        strength: 1,
        color: mixRgb(color, fillColor, clamp(dissolve.x)),
        surface,
        edgeClear: 0,
        refraction: {
          paint: back => {
            back.translate(padX, padTop);
            drawDom(back, root, {
              origin: box,
              skip: el => el === canvas || el === thumb || (el as HTMLElement).dataset.glassSlide === 'band',
              onStale: () => {
                view.dirty = true;
                gl.wake();
              },
            });
            paintBand(back, box);
          },
          refract: lerp(6, 37, pc) * OPTICS * lerp(0.06, 1, pc),
          magnify: 0.12 * pc,
          dispersion: 0.12 * pc,
          blurCenter: lerp(0.35, 4, frost),
          blurEdge: lerp(2.2, 4, frost),
          frost,
          part: true,
        },
        cursorLight: true,
        pointerLight: true,
        reflection: props.mirror
          ? {
              height: d,
              paint: (around, reach) => {
                drawAround(
                  around,
                  document.body,
                  { left: box.left - padX, top: box.top - padTop, width: W + 2 * padX, height: h + padTop + padBottom },
                  reach,
                  {
                    skip: el => el === canvas || el === thumb || el.hasAttribute('data-glass-skip'),
                    onStale: () => {
                      view.dirty = true;
                      gl.wake();
                    },
                  }
                );
              },
            }
          : undefined,
        screenX: box.left + cx,
        screenY: box.top + h / 2,
      };
    },
    drawn: () => {
      if (!lensOn || 'glassMoving' in root.dataset) return;
      root.dataset.glassMoving = '';
      if (input !== 'none' || press.x > 0.05) root.dataset.glassTraveling = '';
    },
    lost: () => {
      engine = null;
      stopLens();
      wake();
    },
  };

  const usable = () => !locked && !props.disabled && slideState.value === 'idle';
  const localX = (e: PointerEvent) => e.clientX - root.getBoundingClientRect().left;
  const onMove = (e: PointerEvent) => {
    if (input !== 'drag' || e.pointerId !== finger) return;
    dragGoal = localX(e) - grab;
    const t = e.timeStamp;
    trail.push({ x: dragGoal, t });
    while (trail.length > 2 && t - trail[0]!.t > FLICK.window) trail.shift();
    if (dragGoal >= travel) commit();
    wake();
  };
  const onUp = (e: PointerEvent) => {
    if (input !== 'drag' || e.pointerId !== finger) return;
    finger = -1;
    root.style.cursor = '';
    const way = clamp(dragGoal, 0, travel) / travel;
    const first = trail[0];
    const speed =
      first && e.timeStamp - first.t > 0 && e.timeStamp - first.t <= FLICK.window * 2
        ? (dragGoal - first.x) / (e.timeStamp - first.t)
        : 0;
    trail = [];
    // 抬手结算：滑行比例达到 threshold，或超过半程且甩动速度达标（FLICK）均触发提交，否则弹回起点
    if (e.type === 'pointerup' && (way >= props.threshold || (way >= FLICK.from && speed >= FLICK.speed))) commit();
    else input = 'none';
    wake();
  };
  const onDown = (e: PointerEvent) => {
    if (e.button !== 0 || input === 'drag' || !usable()) return;
    const at = localX(e);
    const left = pad + x.x;
    if (at < left - 10 || at > left + d + 10) return;
    nudged = true;
    input = 'drag';
    finger = e.pointerId;
    grab = at - x.x;
    dragGoal = x.x;
    trail = [{ x: x.x, t: e.timeStamp }];
    try {
      root.setPointerCapture(e.pointerId);
    } catch {}
    root.style.cursor = 'grabbing';
    startLens();
    wake();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (!usable()) return;
    const k = e.key;
    const step =
      k === 'ArrowRight' || k === 'ArrowUp'
        ? 0.1
        : k === 'ArrowLeft' || k === 'ArrowDown'
          ? -0.1
          : k === 'PageUp'
            ? 0.25
            : k === 'PageDown'
              ? -0.25
              : 0;
    const holds = k === ' ' || k === 'Enter';
    if (!step && !holds && k !== 'Home' && k !== 'End') return;
    e.preventDefault();
    if (input === 'drag' || (holds && e.repeat)) return;
    nudged = true;
    if (holds) {
      input = 'hold';
      hold = clamp(x.x / travel);
    } else {
      keyValue = k === 'Home' ? 0 : k === 'End' ? 1 : clamp((input === 'keys' ? keyValue : 0) + step);
      input = 'keys';
      if (keyValue >= 0.999) commit();
      else if (keyValue <= 0.001) input = 'none';
    }
    startLens();
    wake();
  };
  const letGo = () => {
    if (input !== 'hold' && input !== 'keys') return;
    input = 'none';
    wake();
  };
  const onKeyUp = (e: KeyboardEvent) => {
    if (input === 'hold' && (e.key === ' ' || e.key === 'Enter')) letGo();
  };

  controller = {
    unlock: () => {
      if (!locked) return;
      arrived = false;
      reopening = true;
      input = 'none';
      wake();
    },
    wake: () => {
      syncShimmer();
      wake();
    },
  };

  root.addEventListener('pointerdown', onDown);
  root.addEventListener('pointermove', onMove);
  root.addEventListener('pointerup', onUp);
  root.addEventListener('pointercancel', onUp);
  root.addEventListener('keydown', onKeyDown);
  root.addEventListener('keyup', onKeyUp);
  root.addEventListener('blur', letGo);

  const io = new IntersectionObserver(([entry]) => {
    view.visible = !!entry?.isIntersecting;
    if (view.visible) {
      startLens();
      view.dirty = true;
      wake();
    }
    syncShimmer();
  });
  io.observe(root);
  const ro = new ResizeObserver(() => {
    measure();
    write();
    if (lensOn) view.dirty = true;
    wake();
  });
  ro.observe(root);
  document.fonts?.addEventListener('loadingdone', forgetLit);
  // 闲置引导轻推：未操作且可见时每隔 HINT_EVERY 毫秒给滑块一次短促向右速度冲量提示可滑动
  const nudge = window.setInterval(() => {
    if (nudged || !props.hint || !usable() || input !== 'none' || !view.visible || reduced.matches || document.hidden) return;
    x.v = 8 * d;
    wake();
  }, HINT_EVERY);

  measure();
  write();
  engine?.add(view);

  cleanupFn = () => {
    engine?.remove(view);
    cancelAnimationFrame(raf);
    clearInterval(nudge);
    bands.forEach(one => one.cancel());
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    io.disconnect();
    ro.disconnect();
    document.fonts?.removeEventListener('loadingdone', forgetLit);
    root.removeEventListener('pointerdown', onDown);
    root.removeEventListener('pointermove', onMove);
    root.removeEventListener('pointerup', onUp);
    root.removeEventListener('pointercancel', onUp);
    root.removeEventListener('keydown', onKeyDown);
    root.removeEventListener('keyup', onKeyUp);
    root.removeEventListener('blur', letGo);
    root.style.cursor = '';
    delete root.dataset.glassMoving;
    delete root.dataset.glassTraveling;
    root.style.removeProperty('--glass-slide-ink');
  };
});

onBeforeUnmount(() => {
  alive = false;
  clearTimeout(resetTimer);
  cleanupFn?.();
  controller = null;
});
</script>

<template>
  <div
    ref="rootRef"
    role="slider"
    :tabindex="disabled ? -1 : 0"
    :aria-label="label"
    :aria-valuemin="0"
    :aria-valuemax="100"
    :aria-valuenow="slideState === 'idle' ? 0 : 100"
    :aria-valuetext="statusText || undefined"
    :aria-busy="slideState === 'pending'"
    :aria-disabled="disabled || slideState !== 'idle' ? 'true' : undefined"
    data-glass-host=""
    :data-state="slideState"
    :data-disabled="disabled ? '' : undefined"
    class="relative isolate block w-full cursor-grab touch-pan-y [-webkit-tap-highlight-color:transparent] rounded-full font-medium whitespace-nowrap text-neutral-600 outline-none select-none focus-visible:ring-2 focus-visible:ring-[#3291FF] focus-visible:ring-offset-2 aria-disabled:cursor-default data-[disabled]:cursor-not-allowed data-[disabled]:opacity-40 dark:text-neutral-300"
    :class="s.host"
  >
    <canvas
      ref="canvasRef"
      data-glass-canvas=""
      aria-hidden="true"
      style="position: absolute; z-index: 30; max-width: none; pointer-events: none; width: 0; height: 0"
    />
    <!-- 轨道背景床、确认成功纯色层与左侧滑出的状态提示文案 -->
    <span aria-hidden="true" data-glass-slide="track" class="absolute inset-y-0 right-0 left-0">
      <span
        data-glass-slide="bed"
        class="absolute inset-x-0 -inset-y-2 rounded-full bg-black/[0.06] dark:bg-white/[0.1]"
        :style="{ clipPath: REST }"
      />
      <span
        data-glass-slide="done"
        class="absolute inset-0 rounded-full opacity-0"
        :class="fillClassName"
      />
      <span
        data-glass-slide="status"
        class="absolute top-0 right-full flex h-full items-center pr-3 text-neutral-900 opacity-0 dark:text-white"
      >
        <span :key="lastStatus" :data-glass-in="touched ? '' : undefined">{{ lastStatus }}</span>
      </span>
    </span>
    <span
      aria-hidden="true"
      data-glass-slide="label"
      class="absolute inset-y-0 right-0 flex items-center justify-center overflow-hidden px-2"
      :class="[s.label, failed ? 'text-red-600 dark:text-red-400' : '']"
    >
      <span v-if="shimmers" class="relative">
        <span class="motion-safe:text-neutral-400 dark:motion-safe:text-neutral-500">{{ text }}</span>
        <span
          data-glass-slide="band"
          class="absolute inset-0 [transform:translateX(-75%)] text-black motion-reduce:hidden dark:text-white"
          :style="bandStyle"
        >
          <span class="absolute inset-0 [transform:translateX(75%)]">{{ text }}</span>
        </span>
      </span>
      <template v-else>{{ text }}</template>
    </span>
    <!-- 随滑块拉伸的液态填充条及其内部反色文案副本 -->
    <span
      aria-hidden="true"
      data-glass-slide="fill"
      class="absolute -top-1 left-1 overflow-hidden rounded-full"
      :class="[s.fill, fillClassName]"
      :style="{ clipPath: REST }"
    >
      <span
        data-glass-slide="copy"
        class="absolute top-1 flex items-center justify-center overflow-hidden px-2"
        :class="s.copy"
      >
        {{ text }}
      </span>
    </span>
    <!-- 滑块主体：包含回退白圆盘、可变形箭头/对勾图标及加载态旋转指示器 -->
    <span
      aria-hidden="true"
      data-glass-slide="thumb"
      class="absolute top-1 left-1 z-40 flex items-center justify-center text-neutral-900 transition-colors duration-150 [&_svg]:shrink-0"
      :class="[
        s.thumb,
        fill ? '[[data-glass-traveling]_&]:text-[color:var(--glass-slide-ink)]' : 'dark:[[data-glass-traveling]_&]:text-white',
      ]"
    >
      <span
        data-glass-slide="disc"
        class="absolute inset-0 rounded-full bg-white shadow-[0_1px_2px_rgb(0_0_0/0.14),0_3px_8px_rgb(0_0_0/0.12)] [[data-glass-moving]_&]:opacity-0"
      />
      <span data-glass-slide="mark" class="relative flex" :class="mirror ? 'transition-[filter] duration-200 [[data-glass-traveling]_&]:[filter:drop-shadow(0_0_5px_rgb(255_255_255/0.35))]' : ''">
        <span data-glass-slide="glyph" class="flex">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.25">
            <path data-glass-slide="ink" :d="markPath(0)" />
          </svg>
        </span>
      </span>
      <span data-glass-slide="spinner" class="absolute inset-0 flex items-center justify-center opacity-0">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" data-glass-spin="">
          <path d="M21 12a9 9 0 1 1-6.22-8.56" />
        </svg>
      </span>
      <span data-glass-slide="check" class="absolute inset-0 flex items-center justify-center text-[color:var(--glass-slide-ink)] opacity-0">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.25">
          <path :d="markPath(1)" />
        </svg>
      </span>
    </span>
    <span role="status" class="sr-only">
      {{ statusText || (failed ? (errorLabel ?? '') : '') }}
    </span>
  </div>
</template>
