<!--
  对话框根组件（基于 Reka-UI DialogRoot 封装）
  透传弹窗开关受控状态（open/defaultOpen/modal）及 update:open 等事件，管理子级 Trigger/Content/Overlay 的上下文协调。
-->
<script setup lang="ts">
import { DialogRoot, type DialogRootEmits, type DialogRootProps, useForwardPropsEmits } from 'reka-ui'

const props = defineProps<DialogRootProps>()
const emits = defineEmits<DialogRootEmits>()

// 将 DialogRoot 的全部 props 与 emits 保持响应式透传给底层 Reka-UI 组件
const forwarded = useForwardPropsEmits(props, emits)
</script>

<template>
  <DialogRoot
    data-slot="dialog"
    v-bind="forwarded"
  >
    <slot />
  </DialogRoot>
</template>
