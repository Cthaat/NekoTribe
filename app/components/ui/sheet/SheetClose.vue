<!--
  Sheet 抽屉关闭触发组件，封装 Reka-UI 的 DialogClose。
  用于在抽屉正文或页脚内绑定关闭动作，支持通过 as-child 将关闭行为注入自定义按钮。
-->
<script setup lang="ts">
import { DialogClose, type DialogCloseProps } from 'reka-ui'

// 透传 as / asChild 等 DialogCloseProps
const props = defineProps<DialogCloseProps>()
</script>

<template>
  <DialogClose
    data-slot="sheet-close"
    v-bind="props"
  >
    <slot />
  </DialogClose>
</template>
