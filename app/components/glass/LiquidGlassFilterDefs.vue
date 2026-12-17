<!--
  全局液态玻璃 SVG 滤镜定义与渲染能力探测挂载点（LiquidGlassFilterDefs）：
  - 在应用根布局挂载一次，提供 `#nekotribe-liquid-refract` 边缘折射位移滤镜（供 Blink 内核 `backdrop-filter: url(...)` 降级通道使用）。
  - 探测并同步 `document.documentElement.dataset.glassEngine`（优先级：`webgl2` > `blink` > 移除回退纯 CSS），同时响应 `prefers-reduced-transparency` 动态变化。
  - 在捕获阶段监听全局滚动，为 `<html>` 维护防抖 150ms 的 `data-glass-scrolling` 标记，用于在滚动期间降低滤镜开销。
-->
<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue';
import { getGlassEngine } from '@/lib/liquid-glass/engine';
import { prefersReducedTransparency } from '@/lib/liquid-glass/constants';

// 边缘折射位移贴图：以中性灰 rgb(128,128,128) 为零偏移基底，R 通道编码水平边沿折射梯度、G 通道编码垂直边沿折射梯度
const BEZEL_MAP_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100"><defs><linearGradient id="gx" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="rgb(232,128,128)" stop-opacity="0.72"/><stop offset="7%" stop-color="rgb(176,128,128)" stop-opacity="0.42"/><stop offset="16%" stop-color="rgb(128,128,128)" stop-opacity="0"/><stop offset="84%" stop-color="rgb(128,128,128)" stop-opacity="0"/><stop offset="93%" stop-color="rgb(80,128,128)" stop-opacity="0.42"/><stop offset="100%" stop-color="rgb(24,128,128)" stop-opacity="0.72"/></linearGradient><linearGradient id="gy" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="rgb(128,232,128)" stop-opacity="0.72"/><stop offset="7%" stop-color="rgb(128,176,128)" stop-opacity="0.42"/><stop offset="16%" stop-color="rgb(128,128,128)" stop-opacity="0"/><stop offset="84%" stop-color="rgb(128,128,128)" stop-opacity="0"/><stop offset="93%" stop-color="rgb(128,80,128)" stop-opacity="0.42"/><stop offset="100%" stop-color="rgb(128,24,128)" stop-opacity="0.72"/></linearGradient></defs><rect width="100" height="100" fill="rgb(128,128,128)"/><rect width="100" height="100" rx="22" ry="22" fill="url(#gx)"/><rect width="100" height="100" rx="22" ry="22" fill="url(#gy)"/></svg>`;
const displacementMapUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(BEZEL_MAP_SVG)}`;

/**
 * 探测当前运行环境的液态玻璃渲染档位并写入 `html[data-glass-engine]`：
 * 1. 系统要求减弱透明度时直接移除属性，强制回退高对比实底样式；
 * 2. WebGL2 GlassEngine 可用时标记为 `webgl2`；
 * 3. Blink 内核且支持 SVG URL backdrop-filter 时标记为 `blink`；
 * 4. 其余环境移除属性，由普通 backdrop-blur 样式接管。
 */
function syncEngineAttribute(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (prefersReducedTransparency()) {
    delete document.documentElement.dataset.glassEngine;
    return;
  }
  if (getGlassEngine()) {
    document.documentElement.dataset.glassEngine = 'webgl2';
    return;
  }
  if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function') {
    const ua = navigator.userAgent;
    const isBlink =
      /Chrome|Chromium|Edg|OPR|Brave/i.test(ua) &&
      !/Firefox|FxiOS/i.test(ua) &&
      (Boolean((window as unknown as { chrome?: unknown }).chrome) || /AppleWebKit\/537\.36/i.test(ua));
    if (isBlink && CSS.supports('backdrop-filter', 'url(#nekotribe-liquid-refract)')) {
      document.documentElement.dataset.glassEngine = 'blink';
      return;
    }
  }
  delete document.documentElement.dataset.glassEngine;
}

let rtMedia: MediaQueryList | null = null;
let stopTrackingScroll: (() => void) | undefined;

onMounted(() => {
  syncEngineAttribute();
  if (typeof window === 'undefined') return;
  if (typeof window.matchMedia === 'function') {
    rtMedia = window.matchMedia('(prefers-reduced-transparency: reduce)');
    rtMedia.addEventListener('change', syncEngineAttribute);
  }
  const root = document.documentElement;
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce), (prefers-reduced-transparency: reduce)');
  let idleTimer: number | undefined;
  // 任意滚动容器触发滚动时打上 data-glass-scrolling 标记，静默 150ms 后恢复完整光学效果
  function onScroll() {
    if (root.dataset.glassIntensity === 'subtle' || reduced?.matches) return;
    if (idleTimer === undefined) root.dataset.glassScrolling = '';
    window.clearTimeout(idleTimer);
    idleTimer = window.setTimeout(() => {
      delete root.dataset.glassScrolling;
      idleTimer = undefined;
    }, 150);
  }

  // Capture includes independently scrolling panes such as the mailbox.
  document.addEventListener('scroll', onScroll, { capture: true, passive: true });
  stopTrackingScroll = () => {
    document.removeEventListener('scroll', onScroll, true);
    window.clearTimeout(idleTimer);
    delete root.dataset.glassScrolling;
    delete root.dataset.glassEngine;
  };
});

onBeforeUnmount(() => {
  rtMedia?.removeEventListener('change', syncEngineAttribute);
  stopTrackingScroll?.();
});
</script>

<template>
  <svg
    aria-hidden="true"
    width="0"
    height="0"
    class="pointer-events-none fixed -z-10 h-0 w-0 overflow-hidden"
  >
    <defs>
      <filter
        id="nekotribe-liquid-refract"
        x="-10%"
        y="-10%"
        width="120%"
        height="120%"
        color-interpolation-filters="sRGB"
      >
        <feImage
          :href="displacementMapUri"
          result="bezel"
          preserveAspectRatio="none"
          x="0"
          y="0"
          width="100%"
          height="100%"
        />
        <feDisplacementMap
          in="SourceGraphic"
          in2="bezel"
          scale="7"
          xChannelSelector="R"
          yChannelSelector="G"
        />
      </filter>
    </defs>
  </svg>
</template>
