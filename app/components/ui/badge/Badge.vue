<!--
  徽章标签组件（Badge）：基于 Reka UI Primitive 与 CVA badgeVariants 实现，支持通过 as / asChild 多态渲染为 span、a 或 NuxtLink。
  关键设计：利用 reactiveOmit 剥离 class 后经 cn() 合并变体与自定义类；当渲染为 <a> 时，badgeVariants 中的 [a&]:hover 规则会自动激活悬停反馈。
-->
<script setup lang="ts">
import type { PrimitiveProps } from 'reka-ui'
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { Primitive } from 'reka-ui'
import { cn } from '@/lib/utils'
import { type BadgeVariants, badgeVariants } from '.'

// 接收 Reka UI Primitive 多态属性（as / asChild）、CVA 视觉变体与附加样式类
const props = defineProps<PrimitiveProps & {
  variant?: BadgeVariants['variant']
  class?: HTMLAttributes['class']
}>()

// 剔除 class，确保外部样式类统一由 cn(badgeVariants(...), props.class) 合并处理
const delegatedProps = reactiveOmit(props, 'class')
</script>

<template>
  <Primitive
    data-slot="badge"
    :class="cn(badgeVariants({ variant }), props.class)"
    v-bind="delegatedProps"
  >
    <slot />
  </Primitive>
</template>
