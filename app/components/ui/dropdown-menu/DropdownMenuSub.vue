<!--
  下拉菜单嵌套子菜单根组件（基于 Reka-UI DropdownMenuSub 封装）
  用于协调次级子菜单（SubTrigger + SubContent）的展开状态与悬停/键盘交互，完整透传 props 与 emits。
-->
<script setup lang="ts">
import {
  DropdownMenuSub,
  type DropdownMenuSubEmits,
  type DropdownMenuSubProps,
  useForwardPropsEmits,
} from 'reka-ui'

const props = defineProps<DropdownMenuSubProps>()
const emits = defineEmits<DropdownMenuSubEmits>()

// 响应式转发子菜单的受控属性与开关事件
const forwarded = useForwardPropsEmits(props, emits)
</script>

<template>
  <DropdownMenuSub data-slot="dropdown-menu-sub" v-bind="forwarded">
    <slot />
  </DropdownMenuSub>
</template>
