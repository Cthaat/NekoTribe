<!--
  Sheet 抽屉打开触发器组件，透传封装 Reka-UI 的 DialogTrigger。
  用于包裹或通过 as-child 增强触发抽屉展开的交互元素。
-->
<script setup lang="ts">
import { DialogTrigger, type DialogTriggerProps } from 'reka-ui'

// 直接透传 DialogTriggerProps，保留 as-child 等组合能力
const props = defineProps<DialogTriggerProps>()
</script>

<template>
  <DialogTrigger
    data-slot="sheet-trigger"
    v-bind="props"
  >
    <slot />
  </DialogTrigger>
</template>
