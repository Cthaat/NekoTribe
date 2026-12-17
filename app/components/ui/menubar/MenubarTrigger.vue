<!--
  顶层菜单触发按钮（MenubarTrigger），基于 Reka UI `MenubarTrigger` 封装。
  位于 `MenubarMenu` 中用于点击或键盘方向键切换展开对应下拉面板，
  聚焦与展开态（data-[state=open]）均高亮强调背景，便于清晰标识当前激活菜单。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { MenubarTrigger, type MenubarTriggerProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收 Reka UI 触发器属性与自定义样式类
const props = defineProps<MenubarTriggerProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 后转发其余交互属性（如 disabled、asChild）
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <MenubarTrigger
    data-slot="menubar-trigger"
    v-bind="forwardedProps"
    :class="
      cn(
        'focus:bg-accent focus:text-accent-foreground data-[state=open]:bg-accent data-[state=open]:text-accent-foreground flex items-center rounded-sm px-2 py-1 text-sm font-medium outline-hidden select-none',
        props.class,
      )
    "
  >
    <slot />
  </MenubarTrigger>
</template>
