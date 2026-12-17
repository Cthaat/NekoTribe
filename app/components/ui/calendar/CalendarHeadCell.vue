<!--
  日历星期表头单元格（CalendarHeadCell）：封装 Reka UI 的 CalendarHeadCell（对应 <th>），展示单个星期缩写标题。
  尺寸契约：固定宽度 w-8 与正文 CalendarCellTrigger 的 size-8 对齐，保证星期列与日期列垂直严丝合缝。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { CalendarHeadCell, type CalendarHeadCellProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收星期表头单元格属性与可选覆盖样式类
const props = defineProps<CalendarHeadCellProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class，确保默认 w-8 宽度及次要色样式可被外部通过 cn() 覆盖
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <CalendarHeadCell
    data-slot="calendar-head-cell"
    :class="cn('text-muted-foreground rounded-md w-8 font-normal text-[0.8rem]', props.class)"
    v-bind="forwardedProps"
  >
    <slot />
  </CalendarHeadCell>
</template>
