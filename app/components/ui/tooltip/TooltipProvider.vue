<!--
  Tooltip 全局延迟配置上下文提供者，封装 Reka-UI 的 TooltipProvider。
  默认将 delayDuration 覆写为 0ms，使全站图标按钮或操作项悬停时能够即时响应提示。
-->
<script setup lang="ts">
import { TooltipProvider as RekaTooltipProvider, type TooltipProviderProps } from 'reka-ui'

// 默认零延迟弹出，调用方仍可通过传参覆写自定义悬停等待时长
const props = withDefaults(defineProps<TooltipProviderProps>(), {
  delayDuration: 0,
})
</script>

<template>
  <RekaTooltipProvider v-bind="props">
    <slot />
  </RekaTooltipProvider>
</template>
