<!--
  卡片头部右侧操作区组件（CardAction）
  配合 CardHeader 的 CSS Grid 布局使用：当存在于 CardHeader 内时，通过 data-slot="card-action"
  触发父级两列网格，自身占据第 2 列并跨 2 行靠右上对齐，常用于放置编辑/更多操作按钮。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

// 接收外部自定义样式类名，与默认网格定位类合并
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <div
    data-slot="card-action"
    :class="cn('col-start-2 row-span-2 row-start-1 self-start justify-self-end', props.class)"
  >
    <slot />
  </div>
</template>
