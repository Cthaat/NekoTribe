<!--
  自定义滚动条轨道与滑块（ScrollBar），基于 Reka UI `ScrollAreaScrollbar` 与 `ScrollAreaThumb` 封装。
  默认纵向（`orientation="vertical"`），根据方向自动切换轨道宽高（2.5 单位）与透明内缩边框，
  通过 `touch-none select-none` 避免拖拽滑块时误触发文本选中或页面触摸滚动。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { ScrollAreaScrollbar, type ScrollAreaScrollbarProps, ScrollAreaThumb } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收滚动条方向配置（默认 vertical）与自定义样式类
const props = withDefaults(defineProps<ScrollAreaScrollbarProps & { class?: HTMLAttributes['class'] }>(), {
  orientation: 'vertical',
})

// 剥离 class，保留 orientation 等属性透传给 ScrollAreaScrollbar
const delegatedProps = reactiveOmit(props, 'class')
</script>

<template>
  <ScrollAreaScrollbar
    data-slot="scroll-area-scrollbar"
    v-bind="delegatedProps"
    :class="
      cn('flex touch-none p-px transition-colors select-none',
         orientation === 'vertical'
           && 'h-full w-2.5 border-l border-l-transparent',
         orientation === 'horizontal'
           && 'h-2.5 flex-col border-t border-t-transparent',
         props.class)"
  >
    <ScrollAreaThumb
      data-slot="scroll-area-thumb"
      class="bg-border relative flex-1 rounded-full"
    />
  </ScrollAreaScrollbar>
</template>
