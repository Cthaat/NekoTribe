<!--
  菜单栏分组标题（MenubarLabel），基于 Reka UI `MenubarLabel` 封装。
  用于不可交互的菜单分区说明文字，支持 `inset` 属性在存在左侧指示图标的菜单中保持文字左对齐。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { MenubarLabel, type MenubarLabelProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收 Reka UI 标签属性并扩展 class 与左侧缩进开关 inset
const props = defineProps<MenubarLabelProps & { class?: HTMLAttributes['class'], inset?: boolean }>()
// 剥离 class 与 inset，防止作为冗余属性直接透传到 DOM 节点
const delegatedProps = reactiveOmit(props, 'class', 'inset')
</script>

<template>
  <MenubarLabel
    :data-inset="inset ? '' : undefined"
    v-bind="delegatedProps"
    :class="cn('px-2 py-1.5 text-sm font-medium data-[inset]:pl-8', props.class)"
  >
    <slot />
  </MenubarLabel>
</template>
