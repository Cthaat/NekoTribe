<!--
  日历头部容器组件（基于 Reka-UI CalendarHeader 封装）
  负责承载日历标题及左右翻月按钮，采用相对定位以便前/后导航按钮绝对定位在两侧。
  自动剔除外部 class 并通过 cn 合并，其余 Reka-UI 原生属性通过 useForwardProps 透传。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { CalendarHeader, type CalendarHeaderProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

const props = defineProps<CalendarHeaderProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 后再转发剩余属性，避免覆盖经 cn 合并后的样式类名
const delegatedProps = reactiveOmit(props, 'class')

// 将透传属性保持响应式并转发给底层 Reka-UI CalendarHeader
const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <CalendarHeader
    data-slot="calendar-header"
    :class="cn('flex justify-center pt-1 relative items-center w-full', props.class)"
    v-bind="forwardedProps"
  >
    <slot />
  </CalendarHeader>
</template>
