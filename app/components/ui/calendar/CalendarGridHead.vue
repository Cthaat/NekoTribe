<!--
  日历表头容器（CalendarGridHead）：轻量封装 Reka UI 的 CalendarGridHead（对应 <thead>），承载星期标题行。
  说明：直接 v-bind 透传全部 props（含可选 class），并通过 data-slot="calendar-grid-head" 暴露样式定位钩子。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { CalendarGridHead, type CalendarGridHeadProps } from 'reka-ui'

// 接收表头基础属性与可选样式类并整体透传给底层 CalendarGridHead
const props = defineProps<CalendarGridHeadProps & { class?: HTMLAttributes['class'] }>()
</script>

<template>
  <CalendarGridHead
    data-slot="calendar-grid-head"
    v-bind="props"
  >
    <slot />
  </CalendarGridHead>
</template>
