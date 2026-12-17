<!--
  区间日历顶部标题栏容器（RangeCalendarHeader），基于 Reka UI `RangeCalendarHeader` 封装。
  作为 `relative` 定位参照并居中展示月份标题，为绝对定位在左右两侧的上/下月翻页按钮提供锚定坐标系。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { RangeCalendarHeader, type RangeCalendarHeaderProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收 Reka UI 标题栏属性与外部扩展样式类
const props = defineProps<RangeCalendarHeaderProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 后响应式透传其余属性
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <RangeCalendarHeader
    data-slot="range-calendar-header"
    :class="cn('flex justify-center pt-1 relative items-center w-full', props.class)"
    v-bind="forwardedProps"
  >
    <slot />
  </RangeCalendarHeader>
</template>
