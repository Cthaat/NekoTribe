<!--
  Select 列表向上滚动按钮组件，基于 Reka-UI 的 SelectScrollUpButton 封装。
  当下拉选项超出视口高度且可向上滚动时由 SelectContent 自动显示，支持通过默认插槽覆盖默认向上箭头图标。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { ChevronUp } from 'lucide-vue-next'
import { SelectScrollUpButton, type SelectScrollUpButtonProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

const props = defineProps<SelectScrollUpButtonProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 后再透传给 Reka-UI 原语，避免外部样式与默认居中布局冲突
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <SelectScrollUpButton
    data-slot="select-scroll-up-button"
    v-bind="forwardedProps"
    :class="cn('flex cursor-default items-center justify-center py-1', props.class)"
  >
    <!-- 默认渲染向上指示图标，允许调用方自定义滚动提示内容 -->
    <slot>
      <ChevronUp class="size-4" />
    </slot>
  </SelectScrollUpButton>
</template>
