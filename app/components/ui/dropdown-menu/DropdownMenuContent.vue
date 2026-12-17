<!--
  下拉菜单浮层内容容器组件（基于 Reka-UI DropdownMenuPortal / DropdownMenuContent 封装）
  经由 Portal 挂载至顶层避免被父容器裁剪，采用项目 Liquid Glass 浮层样式（liquid-glass-popover / glass-float）
  与圆角容器（rounded-[20px]），默认与触发器保持 4px 间距，并基于 Reka-UI CSS 变量限制可用高度与缩放原点。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import {
  DropdownMenuContent,
  type DropdownMenuContentEmits,
  type DropdownMenuContentProps,
  DropdownMenuPortal,
  useForwardPropsEmits,
} from 'reka-ui'
import { cn } from '@/lib/utils'

// 默认与触发元素保持 4px 偏移间距，同时允许调用方覆盖所有定位与碰撞参数
const props = withDefaults(
  defineProps<DropdownMenuContentProps & { class?: HTMLAttributes['class'] }>(),
  {
    sideOffset: 4,
  },
)
const emits = defineEmits<DropdownMenuContentEmits>()

// 剔除外部 class 交由 cn 合并，其余定位/关闭事件通过 useForwardPropsEmits 透传
const delegatedProps = reactiveOmit(props, 'class')

const forwarded = useForwardPropsEmits(delegatedProps, emits)
</script>

<template>
  <DropdownMenuPortal>
    <DropdownMenuContent
      data-slot="dropdown-menu-content"
      v-bind="forwarded"
      :class="cn('liquid-glass-popover text-popover-foreground glass-float z-50 max-h-(--reka-dropdown-menu-content-available-height) min-w-[8rem] origin-(--reka-dropdown-menu-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-[20px] border-0 p-1.5', props.class)"
    >
      <slot />
    </DropdownMenuContent>
  </DropdownMenuPortal>
</template>
