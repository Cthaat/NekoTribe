<!--
  语义化提示框（Alert）根容器：基于 CVA 变体系统提供默认与警示（destructive）两种视觉形态。
  无障碍与布局约定：固定声明 role="alert" 与 data-slot="alert"；网格列布局由 alertVariants 根据是否包含直接子级 svg
  自动在单列与「图标列 + 内容列」之间切换，需配合 AlertTitle 与 AlertDescription 使用。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'
import { type AlertVariants, alertVariants } from '.'

// 接收可选视觉变体（default / destructive）与覆盖样式类
const props = defineProps<{
  class?: HTMLAttributes['class']
  variant?: AlertVariants['variant']
}>()
</script>

<template>
  <div
    data-slot="alert"
    :class="cn(alertVariants({ variant }), props.class)"
    role="alert"
  >
    <slot />
  </div>
</template>
