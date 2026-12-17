<!--
  Table 数据单元格组件（<td>）。
  统一单元格内边距与垂直居中对齐，并针对包含多选框（role="checkbox"）的选择列自动消除右侧冗余内边距及微调基线对齐。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { cn } from '@/lib/utils';

const props = defineProps<{
  class?: HTMLAttributes['class'];
}>();
</script>

<template>
  <td
    :class="
      cn(
        'p-2 align-middle [&:has([role=checkbox])]:pr-0 [&>[role=checkbox]]:translate-y-0.5',
        props.class
      )
    "
  >
    <slot />
  </td>
</template>
