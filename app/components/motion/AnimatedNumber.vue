<!--
  滚轮式数字递增/递减动效组件（AnimatedNumber）：
  - 数值变化时记录旧值 `previous` 并递增 `turn` 强制重建动画层，依据增减方向设置 `--roll`（`100%` 向上滚、`-100%` 向下滚）驱动 `.odometer-in/.odometer-out` CSS 过渡。
  - 通过不可见占位节点保持容器宽度与新值对齐，同时提供 `sr-only` 节点确保屏幕阅读器仅播报最新数值。
-->
<script setup lang="ts">
import { ref, watch } from 'vue';

const props = defineProps<{ value: number; hideZero?: boolean }>();
// previous 保存变更前的数值用于退出滚动；turn 作为模板 key 每次数值变化重播 CSS 进出场动画
const previous = ref(props.value);
const turn = ref(0);
watch(() => props.value, (_, old) => {
  previous.value = old;
  turn.value++;
});
</script>

<template>
  <span v-if="!hideZero || value > 0" class="odometer relative inline-block overflow-hidden align-bottom tabular-nums">
    <span class="invisible" aria-hidden="true">{{ value }}</span>
    <span class="sr-only">{{ value }}</span>
    <span :key="turn" aria-hidden="true" class="absolute inset-0" :style="{ '--roll': value >= previous ? '100%' : '-100%' }">
      <span v-if="turn && (!hideZero || previous > 0)" class="odometer-out">{{ previous }}</span>
      <span :class="{ 'odometer-in': turn }">{{ value }}</span>
    </span>
  </span>
</template>
