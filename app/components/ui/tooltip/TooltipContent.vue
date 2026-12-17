<!--
  Tooltip 浮层内容气泡组件，基于 Reka-UI 的 TooltipPortal、TooltipContent 与 TooltipArrow 封装。
  通过 Portal 挂载到顶层避免受祖先 overflow:hidden 裁切，内置四方向入场缩放/滑动动效与底部菱形指向箭头（默认间距 4px）。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { TooltipArrow, TooltipContent, type TooltipContentEmits, type TooltipContentProps, TooltipPortal, useForwardPropsEmits } from 'reka-ui'
import { cn } from '@/lib/utils'

// 禁用自动属性继承，将自定义属性（如 hidden / aria-*）精确绑定至 Portal 内的 TooltipContent
defineOptions({
  inheritAttrs: false,
})

const props = withDefaults(defineProps<TooltipContentProps & { class?: HTMLAttributes['class'] }>(), {
  sideOffset: 4,
})

const emits = defineEmits<TooltipContentEmits>()

// 剥离 class 后透传定位方位（side / align / sideOffset）与碰撞边界配置
const delegatedProps = reactiveOmit(props, 'class')
const forwarded = useForwardPropsEmits(delegatedProps, emits)
</script>

<template>
  <TooltipPortal>
    <TooltipContent
      data-slot="tooltip-content"
      v-bind="{ ...forwarded, ...$attrs }"
      :class="cn('bg-primary text-primary-foreground animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 z-50 w-fit rounded-xl px-3 py-1.5 text-xs text-balance shadow-sm', props.class)"
    >
      <slot />

      <!-- 使用旋转 45° 小圆角方块绘制指向触发元素的气泡箭头 -->
      <TooltipArrow class="bg-primary fill-primary z-50 size-2.5 translate-y-[calc(-50%_-_2px)] rotate-45 rounded-[2px]" />
    </TooltipContent>
  </TooltipPortal>
</template>
