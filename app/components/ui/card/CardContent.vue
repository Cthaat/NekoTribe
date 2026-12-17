<!--
  卡片主体内容容器组件（CardContent）
  为卡片核心展示区提供统一的水平内边距（px-6）与 data-slot="card-content" 结构标识，
  垂直间距由父级 Card 的 gap-6 统一控制。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

// 接收外部附加类名，按需覆盖默认水平内边距或内部布局
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <div
    data-slot="card-content"
    :class="cn('px-6', props.class)"
  >
    <slot />
  </div>
</template>
