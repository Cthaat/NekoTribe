<!--
  Tooltip 文字提示根容器组件，基于 Reka-UI 的 TooltipRoot 封装。
  维护单个提示气泡的悬停/聚焦开关状态机，需放置在 TooltipProvider 作用域下与 TooltipTrigger/TooltipContent 配合使用。
-->
<script setup lang="ts">
import { TooltipRoot, type TooltipRootEmits, type TooltipRootProps, useForwardPropsEmits } from 'reka-ui'

const props = defineProps<TooltipRootProps>()
const emits = defineEmits<TooltipRootEmits>()

// 完整转发 open / defaultOpen / delayDuration 等属性及 update:open 事件
const forwarded = useForwardPropsEmits(props, emits)
</script>

<template>
  <TooltipRoot
    data-slot="tooltip"
    v-bind="forwarded"
  >
    <slot />
  </TooltipRoot>
</template>
