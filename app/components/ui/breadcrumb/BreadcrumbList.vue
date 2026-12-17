<!--
  面包屑有序列表容器（BreadcrumbList）：输出语义化 <ol>，统一控制面包屑项的换行流式布局、响应式间距与次要文字色。
  上游：直接置于 Breadcrumb 的 <nav> 内，承载全部 BreadcrumbItem 与 BreadcrumbSeparator。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

// 接收外部样式覆盖类，与多行自适应排列和断词基础类合并
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <ol
    data-slot="breadcrumb-list"
    :class="cn('text-muted-foreground flex flex-wrap items-center gap-1.5 text-sm break-words sm:gap-2.5', props.class)"
  >
    <slot />
  </ol>
</template>
