<!--
  区间日历行容器（RangeCalendarGridRow），基于 Reka UI `RangeCalendarGridRow` 封装。
  使用横向弹性布局（`flex`）排列一周 7 列的星期表头或日期单元格。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { RangeCalendarGridRow, type RangeCalendarGridRowProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收 Reka UI 行容器属性与自定义样式类
const props = defineProps<RangeCalendarGridRowProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 后转发其余行属性给底层组件
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <RangeCalendarGridRow
    data-slot="range-calendar-grid-row"
    :class="cn('flex', props.class)" v-bind="forwardedProps"
  >
    <slot />
  </RangeCalendarGridRow>
</template>
