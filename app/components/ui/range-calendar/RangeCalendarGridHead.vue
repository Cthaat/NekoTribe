<!--
  区间日历星期表头区（RangeCalendarGridHead），轻量封装 Reka UI `RangeCalendarGridHead`。
  语义对应日历表格的 `<thead>`，用于包裹星期名称行。
-->
<script lang="ts" setup>
import { RangeCalendarGridHead, type RangeCalendarGridHeadProps } from 'reka-ui'

// 直接透传 RangeCalendarGridHead 原生属性
const props = defineProps<RangeCalendarGridHeadProps>()
</script>

<template>
  <RangeCalendarGridHead
    data-slot="range-calendar-grid-head"
    v-bind="props"
  >
    <slot />
  </RangeCalendarGridHead>
</template>
