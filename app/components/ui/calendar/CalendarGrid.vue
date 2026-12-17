<!--
  日历单月表格容器（CalendarGrid）：封装 Reka UI 的 CalendarGrid，渲染折叠边框的月视图 <table>。
  上游：在 Calendar.vue 中按 grid 数组中每个月循环挂载，内部容纳 CalendarGridHead 与 CalendarGridBody。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { CalendarGrid, type CalendarGridProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收 CalendarGrid 基础属性及可选自定义样式类
const props = defineProps<CalendarGridProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 后转发其余表格语义属性给底层 CalendarGrid
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <CalendarGrid
    data-slot="calendar-grid"
    :class="cn('w-full border-collapse space-x-1', props.class)"
    v-bind="forwardedProps"
  >
    <slot />
  </CalendarGrid>
</template>
