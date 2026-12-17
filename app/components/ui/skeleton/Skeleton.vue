<!--
  通用骨架屏加载占位块组件。
  采用项目自定义的 w3-shimmer 流光扫掠动效（替代默认脉冲闪烁）与主题浅色底纹，具体宽高圆角由外部 class 传入。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

interface SkeletonProps {
  class?: HTMLAttributes['class']
}

const props = defineProps<SkeletonProps>()
</script>

<template>
  <div
    data-slot="skeleton"
    :class="cn('w3-shimmer rounded-md bg-primary/10', props.class)"
  />
</template>
