<!--
  提示框正文描述组件（AlertDescription）：作为 Alert 的子槽位，渲染辅助说明或段落内容。
  布局契约：固定 col-start-2 对齐父级 Alert 的右侧内容列，同时标记 data-slot="alert-description"，
  以便父级 destructive 变体通过 *:data-[slot=alert-description] 选择器覆盖其文字颜色。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

// 接收外部附加样式类，与次要文本色和网格列定位类合并
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <div
    data-slot="alert-description"
    :class="cn('text-muted-foreground col-start-2 grid justify-items-start gap-1 text-sm [&_p]:leading-relaxed', props.class)"
  >
    <slot />
  </div>
</template>
