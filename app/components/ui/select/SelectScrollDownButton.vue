<!--
  下拉列表向下滚动指示按钮（SelectScrollDownButton），基于 Reka UI `SelectScrollDownButton` 封装。
  当 `SelectContent` 内部选项超出可视高度时显示于底部，悬停自动向下平滑滚动列表，
  默认渲染向下箭头 `ChevronDown` 并支持通过默认插槽替换图标。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { ChevronDown } from 'lucide-vue-next'
import { SelectScrollDownButton, type SelectScrollDownButtonProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收 Reka UI 向下滚动按钮属性与自定义样式类
const props = defineProps<SelectScrollDownButtonProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 后响应式转发其余属性给底层组件
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <SelectScrollDownButton
    data-slot="select-scroll-down-button"
    v-bind="forwardedProps"
    :class="cn('flex cursor-default items-center justify-center py-1', props.class)"
  >
    <slot>
      <ChevronDown class="size-4" />
    </slot>
  </SelectScrollDownButton>
</template>
