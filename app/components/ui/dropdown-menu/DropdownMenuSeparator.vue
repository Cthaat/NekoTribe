<!--
  下拉菜单分隔线组件（基于 Reka-UI DropdownMenuSeparator 封装）
  通过 -mx-1 负水平外边距横跨菜单内边距渲染 1px 细分隔线，用于划分不同操作分组。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import {
  DropdownMenuSeparator,
  type DropdownMenuSeparatorProps,
} from 'reka-ui'
import { cn } from '@/lib/utils'

const props = defineProps<DropdownMenuSeparatorProps & {
  class?: HTMLAttributes['class']
}>()

// 剥离外部 class 交由 cn 合并，其余原生属性透传给 DropdownMenuSeparator
const delegatedProps = reactiveOmit(props, 'class')
</script>

<template>
  <DropdownMenuSeparator
    data-slot="dropdown-menu-separator"
    v-bind="delegatedProps"
    :class="cn('bg-border -mx-1 my-1 h-px', props.class)"
  />
</template>
