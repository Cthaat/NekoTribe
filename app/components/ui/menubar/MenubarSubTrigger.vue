<!--
  嵌套子菜单触发项（MenubarSubTrigger），基于 Reka UI `MenubarSubTrigger` 封装。
  悬停或键盘右键可展开对应 `MenubarSubContent`，尾部固定渲染右向箭头图标提示层级关系，
  并支持通过 `inset`（映射 `data-inset`）与含前置图标的同级菜单项保持左对齐。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { ChevronRight } from 'lucide-vue-next'
import { MenubarSubTrigger, type MenubarSubTriggerProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 扩展自定义样式类及左侧缩进标志 inset
const props = defineProps<MenubarSubTriggerProps & { class?: HTMLAttributes['class'], inset?: boolean }>()

// 剥离样式及缩进字段，其余触发器状态属性响应式透传给底层组件
const delegatedProps = reactiveOmit(props, 'class', 'inset')
const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <MenubarSubTrigger
    data-slot="menubar-sub-trigger"
    :data-inset="inset ? '' : undefined"
    v-bind="forwardedProps"
    :class="cn(
      'focus:bg-accent focus:text-accent-foreground data-[state=open]:bg-accent data-[state=open]:text-accent-foreground flex cursor-default items-center rounded-sm px-2 py-1.5 text-sm outline-none select-none data-[inset]:pl-8',
      props.class,
    )"
  >
    <slot />
    <ChevronRight class="ml-auto size-4" />
  </MenubarSubTrigger>
</template>
