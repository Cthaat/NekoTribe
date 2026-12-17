<!--
  日历月份/年份标题组件（基于 Reka-UI CalendarHeading 封装）
  利用作用域插槽向下游暴露 Reka-UI 计算好的 headingValue 文本，默认直接渲染该标题，
  同时也支持调用方通过默认插槽自定义年/月标题排版或交互控件。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { CalendarHeading, type CalendarHeadingProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

const props = defineProps<CalendarHeadingProps & { class?: HTMLAttributes['class'] }>()

// 声明作用域插槽签名，向父组件暴露当前视图的格式化标题 headingValue
defineSlots<{
  default: (props: { headingValue: string }) => unknown
}>()

// 剔除 class 以交由 cn 合并，其余属性交由 useForwardProps 响应式转发
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <CalendarHeading
    v-slot="{ headingValue }"
    data-slot="calendar-heading"
    :class="cn('text-sm font-medium', props.class)"
    v-bind="forwardedProps"
  >
    <slot :heading-value>
      {{ headingValue }}
    </slot>
  </CalendarHeading>
</template>
