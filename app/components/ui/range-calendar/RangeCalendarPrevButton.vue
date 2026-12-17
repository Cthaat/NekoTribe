<!--
  区间日历上月翻页按钮（RangeCalendarPrevButton），基于 Reka UI `RangeCalendarPrev` 封装。
  复用 `buttonVariants({ variant: 'outline' })` 并绝对定位在标题栏左侧（`left-1`），
  默认内置左箭头图标 `ChevronLeft`，悬停时恢复不透明度，支持通过默认插槽替换图标。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { ChevronLeft } from 'lucide-vue-next'
import { RangeCalendarPrev, type RangeCalendarPrevProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'
import { buttonVariants } from '@/components/ui/button'

// 接收 Reka UI 上一月按钮属性（如 prevPage 自定义步进回调）与样式类
const props = defineProps<RangeCalendarPrevProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 并响应式转发剩余属性
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <RangeCalendarPrev
    data-slot="range-calendar-prev-button"
    :class="cn(
      buttonVariants({ variant: 'outline' }),
      'absolute left-1',
      'size-7 bg-transparent p-0 opacity-50 hover:opacity-100',
      props.class,
    )"
    v-bind="forwardedProps"
  >
    <slot>
      <ChevronLeft class="size-4" />
    </slot>
  </RangeCalendarPrev>
</template>
