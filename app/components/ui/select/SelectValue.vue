<!--
  Select 当前选中值展示组件，透传封装 Reka-UI 的 SelectValue。
  放置在 SelectTrigger 内部，负责渲染当前选中项文本或 placeholder，并标记 data-slot="select-value" 供触发器做单行截断布局。
-->
<script setup lang="ts">
import { SelectValue, type SelectValueProps } from 'reka-ui'

// 直接透传 placeholder 等全部 Reka-UI SelectValueProps
const props = defineProps<SelectValueProps>()
</script>

<template>
  <SelectValue
    data-slot="select-value"
    v-bind="props"
  >
    <slot />
  </SelectValue>
</template>
