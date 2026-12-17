<!--
  分页上一页按钮（PaginationPrevious），基于 Reka UI `PaginationPrev` 封装。
  处于首页时由 Reka UI 自动处理禁用态；视觉复用 `buttonVariants` 的 `ghost` 样式，
  窄屏仅显示左箭头图标、sm 以上显示文字标签，支持通过默认插槽自定义显示内容。
-->
<script setup lang="ts">
import type { PaginationPrevProps } from 'reka-ui'
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { ChevronLeftIcon } from 'lucide-vue-next'
import { PaginationPrev, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'
import { buttonVariants, type ButtonVariants } from '@/components/ui/button'

// 复用 Button 尺寸配置（默认 default）并支持外部扩展样式类
const props = withDefaults(defineProps<PaginationPrevProps & {
  size?: ButtonVariants['size']
  class?: HTMLAttributes['class']
}>(), {
  size: 'default',
})

// 剥离 class 与 size，避免覆盖 buttonVariants 组合结果
const delegatedProps = reactiveOmit(props, 'class', 'size')
const forwarded = useForwardProps(delegatedProps)
</script>

<template>
  <PaginationPrev
    data-slot="pagination-previous"
    :class="cn(buttonVariants({ variant: 'ghost', size }), 'gap-1 px-2.5 sm:pr-2.5', props.class)"
    v-bind="forwarded"
  >
    <slot>
      <ChevronLeftIcon />
      <span class="hidden sm:block">Previous</span>
    </slot>
  </PaginationPrev>
</template>
