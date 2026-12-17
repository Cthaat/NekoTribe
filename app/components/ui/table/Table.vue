<!--
  Table 数据表格根容器组件。
  外层通过 overflow-auto 与 overscroll-x-contain 提供水平自适应滚动并阻止横向滚动链触发浏览器前进/后退手势，内层承载语义 <table>。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { cn } from '@/lib/utils';

const props = defineProps<{
  class?: HTMLAttributes['class'];
}>();
</script>

<template>
  <div class="relative w-full max-w-full overflow-auto overscroll-x-contain">
    <table :class="cn('w-full caption-bottom text-sm', props.class)">
      <slot />
    </table>
  </div>
</template>
