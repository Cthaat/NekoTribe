<!--
  Table 表格说明标题组件（<caption>）。
  配合 Table 的 caption-bottom 渲染在表格底部，提供弱化色的辅助说明排版与无障碍表格摘要语义。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { cn } from '@/lib/utils';

const props = defineProps<{
  class?: HTMLAttributes['class'];
}>();
</script>

<template>
  <caption :class="cn('mt-4 text-sm text-muted-foreground', props.class)">
    <slot />
  </caption>
</template>
