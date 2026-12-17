<!--
  区间日历单月表格容器（RangeCalendarGrid），基于 Reka UI `RangeCalendarGrid` 封装。
  承载单个月份的星期表头与日期矩阵，采用 `border-collapse` 表格布局确保多日连续高亮带无缝衔接。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { RangeCalendarGrid, type RangeCalendarGridProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收 Reka UI 月份网格属性与自定义样式类
const props = defineProps<RangeCalendarGridProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 并响应式透传剩余属性
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <RangeCalendarGrid
    data-slot="range-calendar-grid"
    :class="cn('w-full border-collapse space-x-1', props.class)"
    v-bind="forwardedProps"
  >
    <slot />
  </RangeCalendarGrid>
</template>
