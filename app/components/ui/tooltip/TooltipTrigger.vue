<!--
  Tooltip 提示触发器组件，透传封装 Reka-UI 的 TooltipTrigger。
  用于包裹或借助 as-child 附着到需要悬停/聚焦提示的目标交互元素上。
-->
<script setup lang="ts">
import { TooltipTrigger, type TooltipTriggerProps } from 'reka-ui'

// 直接透传 as / asChild 等 TooltipTriggerProps
const props = defineProps<TooltipTriggerProps>()
</script>

<template>
  <TooltipTrigger
    data-slot="tooltip-trigger"
    v-bind="props"
  >
    <slot />
  </TooltipTrigger>
</template>
