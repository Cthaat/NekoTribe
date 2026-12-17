<!--
  面包屑单项容器（BreadcrumbItem）：输出语义化 <li>，以 inline-flex 居中排列链接文本或图标。
  上游：作为 BreadcrumbList 的直接子项，通常包裹 BreadcrumbLink、BreadcrumbPage 或 BreadcrumbEllipsis。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

// 接收外部附加样式类，与行内弹性居中及默认间距类合并
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <li
    data-slot="breadcrumb-item"
    :class="cn('inline-flex items-center gap-1.5', props.class)"
  >
    <slot />
  </li>
</template>
