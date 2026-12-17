<!--
  日历表格主体容器（CalendarGridBody）：轻量封装 Reka UI 的 CalendarGridBody（对应 <tbody>），透传全部属性并标记 data-slot。
  上游：置于 CalendarGrid 内部，承载按周循环生成的多个 CalendarGridRow。
-->
<script lang="ts" setup>
import { CalendarGridBody, type CalendarGridBodyProps } from 'reka-ui'

// 原样接收并透传 Reka UI CalendarGridBodyProps
const props = defineProps<CalendarGridBodyProps>()
</script>

<template>
  <CalendarGridBody
    data-slot="calendar-grid-body"
    v-bind="props"
  >
    <slot />
  </CalendarGridBody>
</template>
