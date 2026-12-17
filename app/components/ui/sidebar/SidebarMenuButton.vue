<!--
  Sidebar 菜单交互按钮外层封装，组合 SidebarMenuButtonChild 与按需挂载的 Tooltip 提示。
  当传入 tooltip（纯文本或动态组件）时自动包裹 Tooltip，并仅在桌面端且侧边栏处于折叠态（collapsed）时显示右侧浮层提示。
-->
<script setup lang="ts">
import type { Component } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import SidebarMenuButtonChild, { type SidebarMenuButtonProps } from './SidebarMenuButtonChild.vue'
import { useSidebar } from './utils'

// 禁用自动属性继承，将事件与 HTML 属性统一转发到内部实际按钮节点 SidebarMenuButtonChild
defineOptions({
  inheritAttrs: false,
})

const props = withDefaults(defineProps<SidebarMenuButtonProps & {
  tooltip?: string | Component
}>(), {
  as: 'button',
  variant: 'default',
  size: 'default',
})

// 读取侧边栏折叠状态与设备类型，决定 TooltipContent 是否隐藏
const { isMobile, state } = useSidebar()

// 剥离 tooltip，其余按钮变体与多态属性透传给子按钮
const delegatedProps = reactiveOmit(props, 'tooltip')
</script>

<template>
  <SidebarMenuButtonChild v-if="!tooltip" v-bind="{ ...delegatedProps, ...$attrs }">
    <slot />
  </SidebarMenuButtonChild>

  <Tooltip v-else>
    <TooltipTrigger as-child>
      <SidebarMenuButtonChild v-bind="{ ...delegatedProps, ...$attrs }">
        <slot />
      </SidebarMenuButtonChild>
    </TooltipTrigger>
    <!-- 仅在桌面端收起为图标栏时展示提示，展开态与移动端均隐藏 -->
    <TooltipContent
      side="right"
      align="center"
      :hidden="state !== 'collapsed' || isMobile"
    >
      <template v-if="typeof tooltip === 'string'">
        {{ tooltip }}
      </template>
      <component :is="tooltip" v-else />
    </TooltipContent>
  </Tooltip>
</template>
