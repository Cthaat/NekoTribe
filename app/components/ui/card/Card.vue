<!--
  卡片根容器组件（NekoTribe 定制版 shadcn-vue Card）
  以项目全局 bento-card 表面样式替代默认边框卡片（border-0），内部纵向排列头部、正文与底部插槽；
  通过 data-slot="card" 标记结构语义，并支持经由 class 属性追加或覆写容器样式。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

// 允许调用方透传附加类名，经 cn 与 bento-card 基础布局类合并
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <div
    data-slot="card"
    :class="
      cn(
        'bento-card text-card-foreground flex flex-col gap-6 border-0 py-6',
        props.class,
      )
    "
  >
    <slot />
  </div>
</template>
