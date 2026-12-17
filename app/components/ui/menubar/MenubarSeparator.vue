<!--
  菜单栏分割线（MenubarSeparator），基于 Reka UI `MenubarSeparator` 封装。
  在菜单项或菜单分组之间渲染 1px 水平分隔线，负水平外边距（-mx-1）使其左右贴齐弹出面板内边缘。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { MenubarSeparator, type MenubarSeparatorProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收 Reka UI 分割线属性与可选自定义样式类
const props = defineProps<MenubarSeparatorProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 并响应式转发其余原生属性
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <MenubarSeparator
    data-slot="menubar-separator"
    :class=" cn('bg-border -mx-1 my-1 h-px', props.class)"
    v-bind="forwardedProps"
  />
</template>
