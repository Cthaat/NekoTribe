<!--
  嵌套子菜单作用域容器（MenubarSub），基于 Reka UI `MenubarSub` 封装。
  包裹 `MenubarSubTrigger` 与 `MenubarSubContent`，管理二级/多级子菜单的受控或非受控展开状态。
-->
<script setup lang="ts">
import { MenubarSub, type MenubarSubEmits, useForwardPropsEmits } from 'reka-ui'

// 显式声明子菜单展开状态控制属性（受控 open 与初始非受控 defaultOpen）
interface MenubarSubRootProps {
  defaultOpen?: boolean
  open?: boolean
}

const props = defineProps<MenubarSubRootProps>()
const emits = defineEmits<MenubarSubEmits>()

// 将展开状态及 update:open 等事件完整转发至 Reka UI MenubarSub
const forwarded = useForwardPropsEmits(props, emits)
</script>

<template>
  <MenubarSub
    data-slot="menubar-sub"
    v-bind="forwarded"
  >
    <slot />
  </MenubarSub>
</template>
