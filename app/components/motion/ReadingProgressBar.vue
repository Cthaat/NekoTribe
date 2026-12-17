<!--
  顶部阅读进度条（ReadingProgressBar）：
  - 订阅 `useScrollDirection()` 输出的滚动进度 `progress` 与最大可滚动距离 `maxScroll`。
  - 仅在页面可滚动高度大于 220px 且已开始向下滚动（`progress > 0.01`）时显示，并通过 `scaleX` 合成层变换更新进度避免触发回流重排。
-->
<script setup lang="ts">
import { computed } from 'vue';
import { useScrollDirection } from '@/composables/useScrollDirection';

const { t } = useAppLocale();
const { progress, maxScroll } = useScrollDirection();

// 短页面（maxScroll <= 220）或停留在顶部时不显示进度条，减少视觉干扰
const visible = computed(() => maxScroll.value > 220 && progress.value > 0.01);
// 将进度裁剪到 [0, 1] 并使用 scaleX 驱动 GPU 合成动画，避免高频修改 width 导致布局抖动
const barStyle = computed(() => ({
  transform: `scaleX(${Math.min(1, Math.max(0, progress.value)).toFixed(4)})`
}));
</script>

<template>
  <div
    v-show="visible"
    class="pointer-events-none fixed inset-x-0 top-0 z-50 h-[2px] overflow-hidden bg-transparent"
    role="progressbar"
    aria-valuemin="0"
    aria-valuemax="100"
    :aria-valuenow="Math.round(progress * 100)"
    :aria-label="t('motion.readingProgress')"
  >
    <div
      class="h-full w-full origin-left bg-primary/85 transition-transform duration-75 will-change-transform"
      :style="barStyle"
    />
  </div>
</template>
