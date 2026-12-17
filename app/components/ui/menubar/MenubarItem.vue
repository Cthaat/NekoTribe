<!--
  菜单栏普通操作项（MenubarItem），基于 Reka UI `MenubarItem` 封装。
  扩展了 `inset`（左侧缩进对齐带图标/复选框的菜单项）和 `variant`（default / destructive 危险态），
  分别映射为 `data-inset` 与 `data-variant` 属性驱动样式，并完整转发点击选中事件与键盘导航状态。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import {
  MenubarItem,
  type MenubarItemEmits,
  type MenubarItemProps,
  useForwardPropsEmits,
} from 'reka-ui'
import { cn } from '@/lib/utils'

// 扩展样式类、缩进对齐标志与语义变体，其余参数交由 Reka UI 控制禁用及选中行为
const props = defineProps<MenubarItemProps & {
  class?: HTMLAttributes['class']
  inset?: boolean
  variant?: 'default' | 'destructive'
}>()

// 透传底层菜单项的 select 等交互事件
const emits = defineEmits<MenubarItemEmits>()

// 剥离仅用于当前组件视觉与 data 属性控制的字段后再转发 props 与 emits
const delegatedProps = reactiveOmit(props, 'class', 'inset', 'variant')
const forwarded = useForwardPropsEmits(delegatedProps, emits)
</script>

<template>
  <MenubarItem
    data-slot="menubar-item"
    :data-inset="inset ? '' : undefined"
    :data-variant="variant"
    v-bind="forwarded"
    :class="cn(
      `focus:bg-accent focus:text-accent-foreground data-[variant=destructive]:text-destructive-foreground data-[variant=destructive]:focus:bg-destructive/10 dark:data-[variant=destructive]:focus:bg-destructive/40 data-[variant=destructive]:focus:text-destructive-foreground data-[variant=destructive]:*:[svg]:!text-destructive-foreground [&_svg:not([class*='text-'])]:text-muted-foreground relative flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[inset]:pl-8 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4`,
      props.class,
    )"
  >
    <slot />
  </MenubarItem>
</template>
