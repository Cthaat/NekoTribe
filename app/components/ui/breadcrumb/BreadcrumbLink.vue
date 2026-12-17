<!--
  面包屑可点击链接项（BreadcrumbLink）：基于 Reka UI Primitive，默认渲染为 <a>，可通过 as 或 as-child 切换为 NuxtLink 等路由组件。
  视觉反馈：悬停时从父级列表的次要色平滑过渡到前景色（hover:text-foreground transition-colors）。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { Primitive, type PrimitiveProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 扩展 PrimitiveProps（默认渲染为 <a> 标签），并支持通过 class 覆盖悬停过渡样式
const props = withDefaults(defineProps<PrimitiveProps & { class?: HTMLAttributes['class'] }>(), {
  as: 'a',
})
</script>

<template>
  <Primitive
    data-slot="breadcrumb-link"
    :as="as"
    :as-child="asChild"
    :class="cn('hover:text-foreground transition-colors', props.class)"
  >
    <slot />
  </Primitive>
</template>
