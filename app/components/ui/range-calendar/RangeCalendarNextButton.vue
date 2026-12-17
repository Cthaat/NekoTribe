<!--
  区间日历下月翻页按钮（RangeCalendarNextButton），基于 Reka UI `RangeCalendarNext` 封装。
  复用 `buttonVariants({ variant: 'outline' })` 并绝对定位在标题栏右侧（`right-1`），
  默认内置右箭头图标 `ChevronRight`，悬停时由半透明恢复至完全不透明，支持插槽自定义图标。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { ChevronRight } from 'lucide-vue-next'
import { RangeCalendarNext, type RangeCalendarNextProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'
import { buttonVariants } from '@/components/ui/button'

// 接收 Reka UI 下一月按钮属性（如 nextPage 自定义步进回调）与样式类
const props = defineProps<RangeCalendarNextProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 并响应式透传其余属性
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <RangeCalendarNext
    data-slot="range-calendar-next-button"
    :class="cn(
      buttonVariants({ variant: 'outline' }),
      'absolute right-1',
      'size-7 bg-transparent p-0 opacity-50 hover:opacity-100',
      props.class,
    )"
    v-bind="forwardedProps"
  >
    <slot>
      <ChevronRight class="size-4" />
    </slot>
  </RangeCalendarNext>
</template>
