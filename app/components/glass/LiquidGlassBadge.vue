<!--
  液态玻璃跑马灯徽章组件（LiquidGlassBadge）：
  - 在支持 WebGL2 且未开启减弱透明度时，注册到全局 `GlassEngine` 渲染带折射/色散边缘的胶囊透镜，内部绘制平滑循环滚动的文字与圆点。
  - 背景折射采用 1/4 分辨率 DOM 快照缓存（最长复用 500ms 或由 DOM 变化触发失效），在低染色度（tint <= 0.6）时补充周围环境反射采样。
  - 不可用、引擎上下文丢失或系统开启减少动态/透明偏好时，无缝回退到 `data-glass-fallback` 纯 CSS 跑马灯或静态居中文本。
-->
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useSlots, watch } from 'vue';
import { drawAround, drawDom } from '@/lib/liquid-glass/dom-snapshot';
import { getGlassEngine, rgbCss, surfaceColorOf, type GlassView, type Rgb } from '@/lib/liquid-glass/engine';
import { prefersReducedTransparency } from '@/lib/liquid-glass/constants';

const props = withDefaults(
  defineProps<{
    label?: string;
    dotColor?: string;
    speed?: number;
    tint?: number;
    disabled?: boolean;
  }>(),
  {
    label: undefined,
    dotColor: undefined,
    speed: 0.4,
    tint: 0.82,
    disabled: false,
  }
);

const slots = useSlots();
const canvasRef = ref<HTMLCanvasElement | null>(null);

// 透镜光学与悬停加速常量：OPTION_UNITS 为基准高度单位，悬停鼠标时滚动速率平滑加速至 HOVER_SPEED 倍
const OPTION_UNITS = 80;
const OPTICS = (OPTION_UNITS * 1.35) / 120;
const HOVER_SPEED = 3.5;
const HOVER_ACCEL = 1.6;

// 优先取 label 属性；否则从默认插槽的首个纯文本 VNode 提取展示文案，兜底为 'New'
const badgeText = computed(() => {
  if (props.label) return props.label;
  const vnodes = slots.default?.() ?? [];
  const textPart = vnodes.find(v => typeof v.children === 'string')?.children;
  return typeof textPart === 'string' && textPart.trim() ? textPart.trim() : 'New';
});

let cleanupFn: (() => void) | null = null;

/** 卸载当前 GlassView 及所有观察器/事件监听，清理宿主就绪标记。 */
function teardown(): void {
  cleanupFn?.();
  cleanupFn = null;
}

/** 初始化并挂载液态玻璃徽章视图到全局 `GlassEngine`。 */
function mountBadge(): void {
  teardown();
  if (typeof window === 'undefined') return;
  const canvas = canvasRef.value;
  const host = canvas?.parentElement;
  const ctx = canvas?.getContext('2d');
  // 禁用或系统开启减弱透明度偏好时跳过 WebGL 引擎，保留 CSS 回退视图
  const engine = props.disabled || prefersReducedTransparency() ? null : getGlassEngine();
  if (!canvas || !host || !ctx || !engine) return;

  let w = 0;
  let h = 0;
  let surface: Rgb = [1, 1, 1];
  let paint = '#007aff';
  let ink = '#ffffff';
  let dot = '#ffffff';
  let font = '600 12px sans-serif';
  let offset = 0;
  let still = false;
  let rate = 1;
  let hovered = false;
  // 背景 DOM 快照缓存（small 为 1/4 尺寸离屏画布，降低高频帧下的 DOM 光栅化开销）
  const snap = {
    canvas: document.createElement('canvas'),
    small: document.createElement('canvas'),
    stale: true,
    at: 0,
  };

  // 重新量测宿主尺寸与计算样式；临时移除 data-glass-ready 以读取未被引擎隐藏的原始背景色
  const measure = () => {
    w = host.offsetWidth;
    h = host.offsetHeight;
    const s = engine.resolveColor(surfaceColorOf(host.parentElement));
    surface = [s[0], s[1], s[2]];
    const had = 'glassReady' in host.dataset;
    if (had) delete host.dataset.glassReady;
    const st = getComputedStyle(host);
    const p = engine.resolveColor(st.backgroundColor);
    if (had) host.dataset.glassReady = '';
    paint = rgbCss([p[0], p[1], p[2]]);
    ink = st.color;
    dot = props.dotColor ?? st.color;
    font = `${st.fontWeight} ${st.fontSize} ${st.fontFamily}`;
    snap.stale = true;
  };

  // 标记当前视图需重绘并唤醒引擎渲染循环
  const dirty = () => {
    view.dirty = true;
    engine.wake();
  };

  // 注册给 GlassEngine 的视图描述：包含动画步进、光学透镜参数及折射/反射离屏绘制回调
  const view: GlassView = {
    canvas,
    ctx,
    dirty: true,
    visible: false,
    // 每帧推进跑马灯相位：不可见或减少动态时暂停渲染，悬停时指数逼近目标倍速
    step: (dt, reduced) => {
      still = reduced;
      if (reduced || !view.visible) return false;
      rate += ((hovered ? HOVER_SPEED : 1) - rate) * Math.min(1, dt * HOVER_ACCEL);
      offset += dt * props.speed * rate;
      return true;
    },
    lens: refresh => {
      if (refresh || !w) measure();
      if (w < 2 || h < 2) return null;
      // 周围扩展留白以容纳胶囊投影与边缘折射溢出区域
      const padX = 6;
      const padTop = 8;
      const padBottom = Math.round(h * 0.9 + 6);
      const box = host.getBoundingClientRect();
      const text = badgeText.value;
      return {
        left: -padX,
        top: -padTop,
        width: w + 2 * padX,
        height: h + padTop + padBottom,
        unit: h / OPTION_UNITS,
        cx: padX + w / 2,
        cy: padTop + h / 2,
        hx: w / 2,
        hy: h / 2,
        radius: 999,
        bodyX: 0,
        bevel: OPTION_UNITS * 0.42,
        shadow: 0.1,
        shadowSoftness: 30 * OPTICS,
        shadowOffset: 12 * OPTICS,
        strength: 1,
        color: surface,
        surface,
        edgeClear: 0,
        refraction: {
          paint: back => {
            const dpr = back.getTransform().a;
            back.translate(padX, padTop);
            const now = performance.now();
            const W = back.canvas.width;
            const H = back.canvas.height;
            // 快照失效或超过 500ms 节流窗口时重新抓取宿主背后 DOM 内容
            if (snap.stale || now - snap.at > 500) {
              snap.stale = false;
              snap.at = now;
              const sw = Math.max(1, Math.round(W / 4));
              const sh = Math.max(1, Math.round(H / 4));
              snap.small.width = sw;
              snap.small.height = sh;
              const sc = snap.small.getContext('2d');
              if (sc) {
                sc.setTransform(dpr / 4, 0, 0, dpr / 4, (padX * dpr) / 4, (padTop * dpr) / 4);
                sc.fillStyle = rgbCss(surface);
                sc.fillRect(-padX, -padTop, W, H);
                const root = host.offsetParent ?? document.body;
                drawDom(sc, root, {
                  origin: { left: box.left, top: box.top },
                  region: { left: box.left - padX, top: box.top - padTop, right: box.right + padX, bottom: box.bottom + padBottom },
                  skip: el => el === host,
                  onStale: () => {
                    snap.stale = true;
                    dirty();
                  },
                });
              }
            }
            // 将降采样背景平滑放大铺底，再叠加徽章半透明底色与跑马灯文本/分隔点
            back.save();
            back.setTransform(1, 0, 0, 1, 0, 0);
            back.imageSmoothingQuality = 'high';
            back.drawImage(snap.small, 0, 0, W, H);
            back.restore();
            back.globalAlpha = props.tint;
            back.fillStyle = paint;
            back.fillRect(-padX, -padTop, w + 2 * padX, h + padTop + padBottom);
            back.globalAlpha = 1;
            back.font = font;
            back.textBaseline = 'middle';
            back.fillStyle = ink;
            const mid = h / 2 + 0.5;
            if (still) {
              // 减少动态模式下停止滚动，静态居中绘制单份标签文案
              back.textAlign = 'center';
              back.fillText(text, w / 2, mid);
              return;
            }
            const tw = back.measureText(text).width + 12;
            back.textAlign = 'left';
            for (let x = -((offset % 1) * tw) - tw; x < w + tw; x += tw) {
              back.fillStyle = ink;
              back.fillText(text, x + 6, mid);
              back.fillStyle = dot;
              back.fillRect(x - 2, h / 2 - 1.5, 4, 4);
            }
          },
          refract: 22 * OPTICS,
          magnify: 0.1,
          dispersion: 0.12,
          blurCenter: 0,
          blurEdge: 2.2,
          frost: 0,
        },
        cursorLight: true,
        pointerLight: true,
        // 染色不透明度较高（> 0.6）时环境反射视觉贡献极弱，省略周围 DOM 采样以节约性能
        reflection:
          props.tint > 0.6
            ? undefined
            : {
                height: h,
                paint: (around, reach) => {
                  drawAround(
                    around,
                    document.body,
                    { left: box.left - padX, top: box.top - padTop, width: w + 2 * padX, height: h + padTop + padBottom },
                    reach,
                    {
                      skip: el => el === host || el.hasAttribute('data-glass-skip'),
                      onStale: dirty,
                    }
                  );
                },
              },
        screenX: box.left + w / 2,
        screenY: box.top + h / 2,
      };
    },
    drawn: () => {
      host.dataset.glassReady = '';
    },
    lost: () => {
      delete host.dataset.glassReady;
    },
  };

  // 监听可见性、尺寸变更及父容器鼠标悬停以按需驱动或暂停渲染
  const io = new IntersectionObserver(([entry]) => {
    view.visible = !!entry?.isIntersecting;
    dirty();
  });
  io.observe(host);
  const ro = new ResizeObserver(dirty);
  ro.observe(host);
  const parent = host.offsetParent;
  if (parent) ro.observe(parent);
  const enter = (e: Event) => {
    if ((e as PointerEvent).pointerType === 'mouse') hovered = true;
  };
  const leave = () => {
    hovered = false;
  };
  parent?.addEventListener('pointerenter', enter);
  parent?.addEventListener('pointerleave', leave);
  engine.add(view);

  cleanupFn = () => {
    engine.remove(view);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    io.disconnect();
    ro.disconnect();
    parent?.removeEventListener('pointerenter', enter);
    parent?.removeEventListener('pointerleave', leave);
    delete host.dataset.glassReady;
  };
}

onMounted(() => mountBadge());
// 关键配置项变更后在 DOM 更新完毕（flush: 'post'）时重建徽章视图
watch(
  () => [props.label, props.dotColor, props.speed, props.tint, props.disabled],
  () => mountBadge(),
  { flush: 'post' }
);
onBeforeUnmount(() => teardown());
</script>

<template>
  <span
    data-glass-host=""
    class="pointer-events-none inline-flex h-[22px] w-20 items-center overflow-visible rounded-full bg-primary text-[11px] leading-none font-semibold tracking-[-0.01em] text-primary-foreground"
  >
    <!-- WebGL 渲染画布：就绪后由 CSS 隐藏下方回退元素 -->
    <canvas
      ref="canvasRef"
      data-glass-canvas=""
      aria-hidden="true"
      style="position: absolute; max-width: none; pointer-events: none; width: 0; height: 0"
    />
    <!-- 屏幕阅读器可读文案与 CSS 跑马灯 / 减少动态静态回退层 -->
    <span class="sr-only">{{ badgeText }}</span>
    <span
      aria-hidden="true"
      data-glass-fallback=""
      class="flex w-full overflow-hidden rounded-full [mask-image:linear-gradient(to_right,transparent,#000_18%,#000_82%,transparent)] motion-reduce:hidden"
    >
      <span data-glass-marquee="" class="flex w-max shrink-0 items-center">
        <span v-for="i in 4" :key="i" class="flex items-center">
          <span class="px-1.5">{{ badgeText }}</span>
          <span class="size-1 rounded-full" :style="{ background: dotColor ?? 'currentColor' }" />
        </span>
      </span>
    </span>
    <span aria-hidden="true" data-glass-fallback="" class="hidden w-full text-center motion-reduce:block">
      {{ badgeText }}
    </span>
  </span>
</template>
