<!--
  面包屑层级分隔符（BreadcrumbSeparator）：渲染列表项间的视觉分隔元素，默认使用 ChevronRight 图标，支持默认插槽自定义（如斜杠 /）。
  无障碍契约：标记 role="presentation" 与 aria-hidden="true"，避免屏幕阅读器逐个朗读装饰性分隔符。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { ChevronRight } from 'lucide-vue-next'
import { cn } from '@/lib/utils'

// 接收外部覆盖样式类，默认约束直接子级 svg 分隔图标为 size-3.5
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <li
    data-slot="breadcrumb-separator"
    role="presentation"
    aria-hidden="true"
    :class="cn('[&>svg]:size-3.5', props.class)"
  >
    <slot>
      <ChevronRight />
    </slot>
  </li>
</template>
