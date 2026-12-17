<!--
  Table 表尾汇总容器组件（<tfoot>）。
  采用顶部边框与浅色底纹（bg-muted/50）突出统计/汇总行，并移除末行底边框以保持表格边界整洁。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { cn } from '@/lib/utils';

const props = defineProps<{
  class?: HTMLAttributes['class'];
}>();
</script>

<template>
  <tfoot
    :class="
      cn(
        'border-t bg-muted/50 font-medium [&>tr]:last:border-b-0',
        props.class
      )
    "
  >
    <slot />
  </tfoot>
</template>
