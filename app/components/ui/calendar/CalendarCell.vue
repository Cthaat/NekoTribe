<!--
  日历日期单元格容器（CalendarCell）：封装 Reka UI 的 CalendarCell，对应日历表格中的单个日期 td。
  焦点与选中态：内部获得焦点时通过 focus-within:z-20 抬高层级防止焦点环被相邻格裁切；包含已选触发器时通过 :has([data-selected]) 渲染底色高亮。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { CalendarCell, type CalendarCellProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收单元格对应的 DateValue 属性（date）及自定义样式类
const props = defineProps<CalendarCellProps & { class?: HTMLAttributes['class'] }>()

// 剔除 class 后通过 useForwardProps 稳定转发 date 等属性给底层 CalendarCell
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <CalendarCell
    data-slot="calendar-cell"
    :class="cn('relative p-0 text-center text-sm focus-within:relative focus-within:z-20 [&:has([data-selected])]:rounded-md [&:has([data-selected])]:bg-accent', props.class)"
    v-bind="forwardedProps"
  >
    <slot />
  </CalendarCell>
</template>
