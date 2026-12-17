<!--
  对话框打开触发器组件（基于 Reka-UI DialogTrigger 封装）
  透传 DialogTriggerProps（支持 asChild 复用自定义按钮），点击时打开所属 Dialog 并维护 aria-haspopup/aria-expanded。
-->
<script setup lang="ts">
import { DialogTrigger, type DialogTriggerProps } from 'reka-ui'

// 透传全部 Reka-UI DialogTrigger 原生属性
const props = defineProps<DialogTriggerProps>()
</script>

<template>
  <DialogTrigger
    data-slot="dialog-trigger"
    v-bind="props"
  >
    <slot />
  </DialogTrigger>
</template>
