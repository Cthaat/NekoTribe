<!--
  分页跳转首页按钮（PaginationFirst），基于 Reka UI `PaginationFirst` 封装。
  复用全局 `buttonVariants` 的 `ghost` 幽灵样式并支持自定义尺寸，
  窄屏仅显示左箭头图标、sm 及以上断点展示文字标签，默认插槽支持整体替换文案与图标。
-->
<script setup lang="ts">
import type { PaginationFirstProps } from 'reka-ui'
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { ChevronLeftIcon } from 'lucide-vue-next'
import { PaginationFirst, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'
import { buttonVariants, type ButtonVariants } from '@/components/ui/button'

// 复用 Button 尺寸变体（默认 default），并允许外部传入样式类
const props = withDefaults(defineProps<PaginationFirstProps & {
  size?: ButtonVariants['size']
  class?: HTMLAttributes['class']
}>(), {
  size: 'default',
})

// 剥离样式与按钮尺寸字段，其余属性响应式转发给 Reka UI PaginationFirst
const delegatedProps = reactiveOmit(props, 'class', 'size')
const forwarded = useForwardProps(delegatedProps)
</script>

<template>
  <PaginationFirst
    data-slot="pagination-first"
    :class="cn(buttonVariants({ variant: 'ghost', size }), 'gap-1 px-2.5 sm:pr-2.5', props.class)"
    v-bind="forwarded"
  >
    <slot>
      <ChevronLeftIcon />
      <span class="hidden sm:block">First</span>
    </slot>
  </PaginationFirst>
</template>
