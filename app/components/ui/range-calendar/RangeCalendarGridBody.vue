<!--
  区间日历日期主体区（RangeCalendarGridBody），轻量封装 Reka UI `RangeCalendarGridBody`。
  语义对应日历表格的 `<tbody>`，包裹若干按周排列的 `RangeCalendarGridRow`。
-->
<script lang="ts" setup>
import { RangeCalendarGridBody, type RangeCalendarGridBodyProps } from 'reka-ui'

// 直接透传 RangeCalendarGridBody 原生属性
const props = defineProps<RangeCalendarGridBodyProps>()
</script>

<template>
  <RangeCalendarGridBody
    data-slot="range-calendar-grid-body"
    v-bind="props"
  >
    <slot />
  </RangeCalendarGridBody>
</template>
