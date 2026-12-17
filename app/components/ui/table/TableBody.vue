<!--
  Table 表格主体容器组件（<tbody>）。
  自动移除末行底边框（[&_tr:last-child]:border-0），避免与外层卡片或表尾边框产生双线叠加。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue';
import { cn } from '@/lib/utils';

const props = defineProps<{
  class?: HTMLAttributes['class'];
}>();
</script>

<template>
  <tbody :class="cn('[&_tr:last-child]:border-0', props.class)">
    <slot />
  </tbody>
</template>
