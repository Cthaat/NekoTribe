<!--
  卡片头部布局容器组件（CardHeader）
  建立 @container/card-header 容器查询上下文与自适应网格：存在 data-slot="card-action" 子节点时
  自动切换为 [1fr_auto] 两列排版，同时针对移动端收紧水平内边距（px-4 sm:px-6），附加 border-b 时自动补足下内边距。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

// 接收外部样式类名（如添加 border-b 将自动应用 [.border-b]:pb-6）
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <div
    data-slot="card-header"
    :class="cn('@container/card-header grid auto-rows-min grid-rows-[auto_auto] items-start gap-1.5 px-4 sm:px-6 has-data-[slot=card-action]:grid-cols-[1fr_auto] [.border-b]:pb-6', props.class)"
  >
    <slot />
  </div>
</template>
