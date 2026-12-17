<!--
  日历表格行容器（CalendarGridRow）：封装 Reka UI 的 CalendarGridRow（对应 <tr>），默认应用 flex 横向排布星期或日期单元格。
  上游：同时复用于表头星期行（CalendarGridHead 内）与正文周行（CalendarGridBody 内）。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { CalendarGridRow, type CalendarGridRowProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收表格行属性与外部覆盖样式类
const props = defineProps<CalendarGridRowProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 以便与基础 flex 布局类通过 cn() 合并，其余属性由 useForwardProps 透传
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <CalendarGridRow
    data-slot="calendar-grid-row"
    :class="cn('flex', props.class)" v-bind="forwardedProps"
  >
    <slot />
  </CalendarGridRow>
</template>
