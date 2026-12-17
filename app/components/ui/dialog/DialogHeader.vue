<!--
  对话框头部容器组件（DialogHeader）
  用于包裹 DialogTitle 与 DialogDescription，移动端居中对齐、sm 及以上断点左对齐，并提供统一纵向间距。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

// 接收外部样式类名，与默认头部排版类经 cn 合并
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <div
    data-slot="dialog-header"
    :class="cn('flex flex-col gap-2 text-center sm:text-left', props.class)"
  >
    <slot />
  </div>
</template>
