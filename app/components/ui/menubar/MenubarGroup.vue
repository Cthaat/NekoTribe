<!--
  菜单栏选项分组容器（MenubarGroup），轻量封装 Reka UI `MenubarGroup`。
  用于在下拉菜单内部按语义将相关菜单项归组（辅助 ARIA 分组语义），
  透传全部原生 props 并通过默认插槽渲染组内子项。
-->
<script setup lang="ts">
import { MenubarGroup, type MenubarGroupProps } from 'reka-ui'

// 直接透传 Reka UI MenubarGroup 的全部属性（如 as、asChild 等）
const props = defineProps<MenubarGroupProps>()
</script>

<template>
  <MenubarGroup
    data-slot="menubar-group"
    v-bind="props"
  >
    <slot />
  </MenubarGroup>
</template>
