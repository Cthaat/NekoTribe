<!--
  提示框标题组件（AlertTitle）：作为 Alert 的子槽位，展示单行截断的提示标题。
  布局契约：固定 col-start-2 与 AlertDescription 纵向对齐，确保父容器存在前置图标时标题不会错位。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

// 接收外部附加样式类，与单行截断和紧凑字距基础类合并
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <div
    data-slot="alert-title"
    :class="cn('col-start-2 line-clamp-1 min-h-4 font-medium tracking-tight', props.class)"
  >
    <slot />
  </div>
</template>
