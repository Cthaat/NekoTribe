<!--
  Sheet 侧边/底部抽屉根容器组件，基于 Reka-UI 的 DialogRoot 封装。
  负责维护抽屉开关受控/非受控状态及 DialogRoot 上下文，向下游 SheetTrigger、SheetContent 与 SheetClose 提供统一交互协同。
-->
<script setup lang="ts">
import { DialogRoot, type DialogRootEmits, type DialogRootProps, useForwardPropsEmits } from 'reka-ui'

const props = defineProps<DialogRootProps>()
const emits = defineEmits<DialogRootEmits>()

// 完整透传 open / defaultOpen / modal 等属性与 update:open 事件
const forwarded = useForwardPropsEmits(props, emits)
</script>

<template>
  <DialogRoot
    data-slot="sheet"
    v-bind="forwarded"
  >
    <slot />
  </DialogRoot>
</template>
