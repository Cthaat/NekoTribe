<!--
  对话框关闭触发组件（基于 Reka-UI DialogClose 封装）
  透传 DialogCloseProps（支持 asChild），点击后自动关闭所属 DialogRoot 实例。
-->
<script setup lang="ts">
import { DialogClose, type DialogCloseProps } from 'reka-ui'

// 透传全部 Reka-UI DialogClose 原生属性
const props = defineProps<DialogCloseProps>()
</script>

<template>
  <DialogClose
    data-slot="dialog-close"
    v-bind="props"
  >
    <slot />
  </DialogClose>
</template>
