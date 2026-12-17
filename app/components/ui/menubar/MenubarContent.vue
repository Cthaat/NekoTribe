<!--
  菜单栏弹出面板容器（MenubarContent），基于 Reka UI `MenubarPortal` 与 `MenubarContent` 封装。
  通过 Portal 挂载到顶层 DOM，默认左对齐（align="start"、alignOffset=-4、sideOffset=8），
  支持按展开方向触发淡入缩放与滑动动画，并通过 `data-slot="menubar-content"` 暴露样式钩子。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import {
  MenubarContent,
  type MenubarContentProps,
  MenubarPortal,
  useForwardProps,
} from 'reka-ui'
import { cn } from '@/lib/utils'

// 继承 Reka UI 弹出定位参数并设定菜单栏下拉默认对齐偏移，额外允许外部传入样式类
const props = withDefaults(
  defineProps<MenubarContentProps & { class?: HTMLAttributes['class'] }>(),
  {
    align: 'start',
    alignOffset: -4,
    sideOffset: 8,
  },
)

// 剥离自定义 class，避免与 cn 合并后的 class 属性冲突
const delegatedProps = reactiveOmit(props, 'class')

// 响应式转发其余定位、碰撞检测等属性给底层 MenubarContent
const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <MenubarPortal>
    <MenubarContent
      data-slot="menubar-content"
      v-bind="forwardedProps"
      :class="
        cn(
          'bg-popover text-popover-foreground data-[state=open]:animate-in data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 min-w-[12rem] origin-(--reka-menubar-content-transform-origin) overflow-hidden rounded-md border p-1 shadow-md',
          props.class,
        )
      "
    >
      <slot />
    </MenubarContent>
  </MenubarPortal>
</template>
