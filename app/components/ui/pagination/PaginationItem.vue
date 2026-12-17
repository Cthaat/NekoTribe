<!--
  单个页码按钮项（PaginationItem），基于 Reka UI `PaginationListItem` 封装。
  默认使用 `buttonVariants` 的 `icon` 正方形尺寸；依据 `isActive` 在激活态切换为 `outline` 描边样式，
  非激活态保持 `ghost` 样式，以区分当前所在页。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { PaginationListItem, type PaginationListItemProps } from 'reka-ui'
import { cn } from '@/lib/utils'
import { buttonVariants, type ButtonVariants } from '@/components/ui/button'

// 扩展按钮尺寸（默认 icon）、激活状态标志 isActive 与自定义样式类
const props = withDefaults(defineProps<PaginationListItemProps & {
  size?: ButtonVariants['size']
  class?: HTMLAttributes['class']
  isActive?: boolean
}>(), {
  size: 'icon',
})

// 剥离仅用于按钮样式计算的字段，仅将 Reka UI 所需属性（如 value）透传到底层组件
const delegatedProps = reactiveOmit(props, 'class', 'size', 'isActive')
</script>

<template>
  <PaginationListItem
    data-slot="pagination-item"
    v-bind="delegatedProps"
    :class="cn(
      buttonVariants({
        variant: isActive ? 'outline' : 'ghost',
        size,
      }),
      props.class)"
  >
    <slot />
  </PaginationListItem>
</template>
