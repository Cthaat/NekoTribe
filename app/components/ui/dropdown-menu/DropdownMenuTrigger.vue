<!--
  下拉菜单触发器组件（基于 Reka-UI DropdownMenuTrigger 封装）
  透传 DropdownMenuTriggerProps（常搭配 asChild 绑定按钮），负责点击/键盘展开下拉菜单并维护无障碍属性。
-->
<script setup lang="ts">
import { DropdownMenuTrigger, type DropdownMenuTriggerProps, useForwardProps } from 'reka-ui'

const props = defineProps<DropdownMenuTriggerProps>()

// 响应式转发全部 DropdownMenuTrigger 原生属性
const forwardedProps = useForwardProps(props)
</script>

<template>
  <DropdownMenuTrigger
    data-slot="dropdown-menu-trigger"
    v-bind="forwardedProps"
  >
    <slot />
  </DropdownMenuTrigger>
</template>
