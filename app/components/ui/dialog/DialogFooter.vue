<!--
  对话框底部操作栏容器组件（DialogFooter）
  采用响应式排布：移动端倒序纵向堆叠按钮（主操作优先靠上），sm 及以上断点切换为水平右对齐排列。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

// 接收外部附加类名，按需覆写底部操作栏间距或对齐方式
const props = defineProps<{ class?: HTMLAttributes['class'] }>()
</script>

<template>
  <div
    data-slot="dialog-footer"
    :class="cn('flex flex-col-reverse gap-2 sm:flex-row sm:justify-end', props.class)"
  >
    <slot />
  </div>
</template>
