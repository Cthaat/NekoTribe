<!--
  区间日历日期单元格（RangeCalendarCell），基于 Reka UI `RangeCalendarCell` 封装。
  利用 CSS `:has([data-selected])` 为选中区间内的连续单元格铺设浅强调背景，
  并对行首/行尾及起止端点（`data-selection-start` / `data-selection-end`）自动裁切左右圆角形成连贯区间高亮带。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { RangeCalendarCell, type RangeCalendarCellProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收当前单元格对应的日期对象（date）与外部扩展样式类
const props = defineProps<RangeCalendarCellProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 后响应式转发剩余属性至底层 RangeCalendarCell
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <RangeCalendarCell
    data-slot="range-calendar-cell"
    :class="cn('relative p-0 text-center text-sm focus-within:relative focus-within:z-20 [&:has([data-selected])]:bg-accent first:[&:has([data-selected])]:rounded-l-md last:[&:has([data-selected])]:rounded-r-md [&:has([data-selected][data-selection-end])]:rounded-r-md [&:has([data-selected][data-selection-start])]:rounded-l-md', props.class)"
    v-bind="forwardedProps"
  >
    <slot />
  </RangeCalendarCell>
</template>
