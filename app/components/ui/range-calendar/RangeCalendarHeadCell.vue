<!--
  区间日历星期列头单元格（RangeCalendarHeadCell），基于 Reka UI `RangeCalendarHeadCell` 封装。
  固定 `w-8` 宽度与下方日期触发按钮对齐，采用次要文本色与轻量字重呈现星期缩写。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { RangeCalendarHeadCell, type RangeCalendarHeadCellProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收 Reka UI 表头单元格属性与外部样式类
const props = defineProps<RangeCalendarHeadCellProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 后响应式转发剩余属性
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <RangeCalendarHeadCell
    data-slot="range-calendar-head-cell"
    :class="cn('w-8 rounded-md text-[0.8rem] font-normal text-muted-foreground', props.class)"
    v-bind="forwardedProps"
  >
    <slot />
  </RangeCalendarHeadCell>
</template>
