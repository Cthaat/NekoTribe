<!--
  下拉菜单分组容器组件（基于 Reka-UI DropdownMenuGroup 封装）
  用于将语义相关的菜单项归组并提供无障碍 role="group" 结构，原样透传全部 DropdownMenuGroupProps。
-->
<script setup lang="ts">
import { DropdownMenuGroup, type DropdownMenuGroupProps } from 'reka-ui'

// 透传全部 Reka-UI DropdownMenuGroup 原生属性
const props = defineProps<DropdownMenuGroupProps>()
</script>

<template>
  <DropdownMenuGroup
    data-slot="dropdown-menu-group"
    v-bind="props"
  >
    <slot />
  </DropdownMenuGroup>
</template>
