<!--
  卡片底部操作栏容器组件（CardFooter）
  水平居中对齐底部按钮或元信息，并在外部附加 border-t 类时通过 [.border-t]:pt-6 自动补足顶部分隔内边距。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

// 接收外部样式类名（例如附加 border-t 时将联动触发 [.border-t]:pt-6）
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <div
    data-slot="card-footer"
    :class="cn('flex items-center px-6 [.border-t]:pt-6', props.class)"
  >
    <slot />
  </div>
</template>
