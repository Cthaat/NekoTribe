<!--
  下拉菜单根组件（基于 Reka-UI DropdownMenuRoot 封装）
  透传菜单展开状态、模态控制等全部 props 与 emits，为 Trigger/Content/Sub 等子原语提供菜单上下文。
-->
<script setup lang="ts">
import { DropdownMenuRoot, type DropdownMenuRootEmits, type DropdownMenuRootProps, useForwardPropsEmits } from 'reka-ui'

const props = defineProps<DropdownMenuRootProps>()
const emits = defineEmits<DropdownMenuRootEmits>()

// 响应式转发 DropdownMenuRoot 的全部属性与状态变更事件
const forwarded = useForwardPropsEmits(props, emits)
</script>

<template>
  <DropdownMenuRoot
    data-slot="dropdown-menu"
    v-bind="forwarded"
  >
    <slot />
  </DropdownMenuRoot>
</template>
