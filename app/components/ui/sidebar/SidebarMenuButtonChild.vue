<!--
  Sidebar 菜单按钮内核渲染组件，基于 Reka-UI 的 Primitive 与 CVA 变体函数 sidebarMenuButtonVariants 实现。
  负责写入 data-size / data-active 状态供同级 Action 与 Badge 通过 Tailwind peer 选择器联动定位和着色。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { Primitive, type PrimitiveProps } from 'reka-ui'
import { cn } from '@/lib/utils'
import { type SidebarMenuButtonVariants, sidebarMenuButtonVariants } from '.'

/** 侧边栏菜单按钮共享属性契约，供外层 SidebarMenuButton 复用 */
export interface SidebarMenuButtonProps extends PrimitiveProps {
  variant?: SidebarMenuButtonVariants['variant']
  size?: SidebarMenuButtonVariants['size']
  isActive?: boolean
  class?: HTMLAttributes['class']
}

const props = withDefaults(defineProps<SidebarMenuButtonProps>(), {
  as: 'button',
  variant: 'default',
  size: 'default',
})
</script>

<template>
  <Primitive
    data-slot="sidebar-menu-button"
    data-sidebar="menu-button"
    :data-size="size"
    :data-active="isActive"
    :class="cn(sidebarMenuButtonVariants({ variant, size }), props.class)"
    :as="as"
    :as-child="asChild"
    v-bind="$attrs"
  >
    <slot />
  </Primitive>
</template>
