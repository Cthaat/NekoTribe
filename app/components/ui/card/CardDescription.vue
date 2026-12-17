<!--
  卡片副标题/说明文本组件（CardDescription）
  使用语义化 <p> 标签配合柔和次级文字色（text-muted-foreground text-sm），
  通常置于 CardHeader 中紧随 CardTitle 渲染补充信息。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

// 接收外部附加样式类名，与默认描述文本排版样式合并
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <p
    data-slot="card-description"
    :class="cn('text-muted-foreground text-sm', props.class)"
  >
    <slot />
  </p>
</template>
