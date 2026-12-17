<!--
  下拉选择器弹出列表面板（SelectContent），基于 Reka UI `SelectPortal`、`SelectContent` 与 `SelectViewport` 封装。
  默认使用 `position="popper"` 浮层定位并自动对齐触发器宽高变量（`--reka-select-trigger-width/height`），
  视觉采用 NekoTribe Liquid Glass 玻璃态浮层（`liquid-glass-popover`、20px 圆角、无边框与移动端最大宽度约束），
  内置顶部/底部滚动指示按钮并关闭默认属性继承以将 `$attrs` 透传到 Portal 内的内容节点。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import {
  SelectContent,
  type SelectContentEmits,
  type SelectContentProps,
  SelectPortal,
  SelectViewport,
  useForwardPropsEmits,
} from 'reka-ui'
import { cn } from '@/lib/utils'
import { SelectScrollDownButton, SelectScrollUpButton } from '.'

// 关闭根节点自动属性继承，确保透传属性直接落到 Portal 内部的 SelectContent 元素上
defineOptions({
  inheritAttrs: false,
})

// 默认启用 popper 相对定位模式，避免覆盖式弹窗在长列表下错位，同时允许外部追加样式类
const props = withDefaults(
  defineProps<SelectContentProps & { class?: HTMLAttributes['class'] }>(),
  {
    position: 'popper',
  },
)
// 转发浮层关闭与键盘交互事件（escapeKeyDown、pointerDownOutside 等）
const emits = defineEmits<SelectContentEmits>()

// 剥离 class 后统一转发其余定位参数与事件给底层 SelectContent
const delegatedProps = reactiveOmit(props, 'class')

const forwarded = useForwardPropsEmits(delegatedProps, emits)
</script>

<template>
  <SelectPortal>
    <SelectContent
      data-slot="select-content"
      v-bind="{ ...forwarded, ...$attrs }"
      :class="cn(
        'liquid-glass-popover text-popover-foreground data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 relative z-50 max-h-(--reka-select-content-available-height) min-w-[8rem] overflow-x-hidden overflow-y-auto rounded-[20px] border-0',
        'max-w-[calc(100vw-1rem)]',
        position === 'popper'
          && 'data-[side=bottom]:translate-y-1 data-[side=left]:-translate-x-1 data-[side=right]:translate-x-1 data-[side=top]:-translate-y-1',
        props.class,
      )
      "
    >
      <SelectScrollUpButton />
      <SelectViewport :class="cn('p-1', position === 'popper' && 'h-[var(--reka-select-trigger-height)] w-full min-w-[var(--reka-select-trigger-width)] scroll-my-1')">
        <slot />
      </SelectViewport>
      <SelectScrollDownButton />
    </SelectContent>
  </SelectPortal>
</template>
