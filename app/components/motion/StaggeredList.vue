<!--
  列表首屏交错入场动画包装器（StaggeredList）：
  - 仅为索引落在 `[0, maxItems)`（默认前 8 项）的首屏列表项附加 `.stagger-item` 类与 `--stagger-index` 延迟变量，防止长列表后续条目产生过长等待延迟。
-->
<script setup lang="ts">
import { computed } from 'vue';

const props = withDefaults(
  defineProps<{
    index: number;
    maxItems?: number;
  }>(),
  {
    maxItems: 8
  }
);

// 仅前 maxItems 条参与交错入场延迟，超出上限的列表项直接静态渲染以避免迟滞感
const eligible = computed(() => props.index >= 0 && props.index < props.maxItems);
const itemStyle = computed(() =>
  eligible.value ? { '--stagger-index': String(props.index) } : undefined
);
</script>

<template>
  <div :class="eligible ? 'stagger-item' : undefined" :style="itemStyle">
    <slot />
  </div>
</template>
