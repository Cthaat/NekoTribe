<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue';
import { getGlassEngine } from '@/lib/liquid-glass/engine';
import { prefersReducedTransparency } from '@/lib/liquid-glass/constants';

const BEZEL_MAP_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="100" height="100"><defs><linearGradient id="gx" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="rgb(232,128,128)" stop-opacity="0.72"/><stop offset="7%" stop-color="rgb(176,128,128)" stop-opacity="0.42"/><stop offset="16%" stop-color="rgb(128,128,128)" stop-opacity="0"/><stop offset="84%" stop-color="rgb(128,128,128)" stop-opacity="0"/><stop offset="93%" stop-color="rgb(80,128,128)" stop-opacity="0.42"/><stop offset="100%" stop-color="rgb(24,128,128)" stop-opacity="0.72"/></linearGradient><linearGradient id="gy" x1="0%" y1="0%" x2="0%" y2="100%"><stop offset="0%" stop-color="rgb(128,232,128)" stop-opacity="0.72"/><stop offset="7%" stop-color="rgb(128,176,128)" stop-opacity="0.42"/><stop offset="16%" stop-color="rgb(128,128,128)" stop-opacity="0"/><stop offset="84%" stop-color="rgb(128,128,128)" stop-opacity="0"/><stop offset="93%" stop-color="rgb(128,80,128)" stop-opacity="0.42"/><stop offset="100%" stop-color="rgb(128,24,128)" stop-opacity="0.72"/></linearGradient></defs><rect width="100" height="100" fill="rgb(128,128,128)"/><rect width="100" height="100" rx="22" ry="22" fill="url(#gx)"/><rect width="100" height="100" rx="22" ry="22" fill="url(#gy)"/></svg>`;
const displacementMapUri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(BEZEL_MAP_SVG)}`;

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

onMounted(() => {
  syncEngineAttribute();
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    rtMedia = window.matchMedia('(prefers-reduced-transparency: reduce)');
    rtMedia.addEventListener('change', syncEngineAttribute);
  }
});

onBeforeUnmount(() => {
  rtMedia?.removeEventListener('change', syncEngineAttribute);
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
