<!--
  卡片标题组件（CardTitle）
  使用 <h3> 标题层级呈现紧凑半粗体标题（leading-none font-semibold），
  配合 data-slot="card-title" 标识卡片标题语义，置于 CardHeader 中使用。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

// 接收外部样式类名，支持自定义字号、颜色或截断行为
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <h3
    data-slot="card-title"
    :class="cn('leading-none font-semibold', props.class)"
  >
    <slot />
  </h3>
</template>
