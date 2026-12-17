<!--
  单个顶级菜单作用域容器（MenubarMenu），轻量封装 Reka UI `MenubarMenu`。
  作为 `Menubar` 下的直接子项，关联对应的 `MenubarTrigger` 与 `MenubarContent` 形成独立菜单状态上下文。
-->
<script setup lang="ts">
import { MenubarMenu, type MenubarMenuProps } from 'reka-ui'

// 透传 Reka UI MenubarMenu 属性（例如用于受控展开匹配的 value）
const props = defineProps<MenubarMenuProps>()
</script>

<template>
  <MenubarMenu
    data-slot="menubar-menu"
    v-bind="props"
  >
    <slot />
  </MenubarMenu>
</template>
