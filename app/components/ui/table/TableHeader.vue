<!--
  Table 表头分组容器组件（<thead>）。
  为内部所有表头行统一施加底部分隔边框，用于分隔列标题区域与表格数据主体。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { cn } from '@/lib/utils';

const props = defineProps<{
  class?: HTMLAttributes['class'];
}>();
</script>

<template>
  <thead :class="cn('[&_tr]:border-b', props.class)">
    <slot />
  </thead>
</template>
