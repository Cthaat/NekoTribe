<!--
  气泡弹窗触发元素（PopoverTrigger），轻量封装 Reka UI `PopoverTrigger`。
  负责绑定点击切换与无障碍属性（`aria-expanded`、`aria-controls`），支持通过 `asChild` 复用自定义按钮元素。
-->
<script setup lang="ts">
import { PopoverTrigger, type PopoverTriggerProps } from 'reka-ui'

// 直接透传 PopoverTrigger 的全部属性（如 as、asChild）
const props = defineProps<PopoverTriggerProps>()
</script>

<template>
  <PopoverTrigger
    data-slot="popover-trigger"
    v-bind="props"
  >
    <slot />
  </PopoverTrigger>
</template>
