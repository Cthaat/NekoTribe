<!--
  区间日历当前月份标题（RangeCalendarHeading），基于 Reka UI `RangeCalendarHeading` 封装。
  自动展示 Reka UI 按 locale 格式化后的年月文案（`headingValue`），同时通过具名类型作用域插槽
  允许调用方自定义标题格式或嵌入快捷年月选择器。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { RangeCalendarHeading, type RangeCalendarHeadingProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收 Reka UI 标题属性与自定义样式类
const props = defineProps<RangeCalendarHeadingProps & { class?: HTMLAttributes['class'] }>()

// 声明默认作用域插槽类型，向上暴露格式化后的年月字符串 headingValue
defineSlots<{
  default: (props: { headingValue: string }) => unknown
}>()

// 剥离 class 后转发其余属性给底层组件
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <RangeCalendarHeading
    v-slot="{ headingValue }"
    data-slot="range-calendar-heading"
    :class="cn('text-sm font-medium', props.class)"
    v-bind="forwardedProps"
  >
    <slot :heading-value>
      {{ headingValue }}
    </slot>
  </RangeCalendarHeading>
</template>
