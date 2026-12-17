<!--
  气泡弹窗内容浮层（PopoverContent），基于 Reka UI `PopoverPortal` 与 `PopoverContent` 封装。
  通过 Portal 挂载至顶层节点避免父容器 overflow 裁剪，默认居中对齐（align="center"、sideOffset=4）；
  视觉上集成 NekoTribe Liquid Glass 玻璃态浮层样式（`liquid-glass-popover` / `glass-float` / 20px 圆角）
  并限制最大宽度适配移动端视口，同时关闭默认属性继承以便将 `$attrs` 透传到实际浮层节点。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import {
  PopoverContent,
  type PopoverContentEmits,
  type PopoverContentProps,
  PopoverPortal,
  useForwardPropsEmits,
} from 'reka-ui'
import { cn } from '@/lib/utils'

// 禁用根节点默认属性透传，确保外部传入的 aria-*/id/style 等属性准确绑定到 Portal 内的 PopoverContent
defineOptions({
  inheritAttrs: false,
})

// 设置默认居中对齐与 4px 间距，额外允许外部传入样式类
const props = withDefaults(
  defineProps<PopoverContentProps & { class?: HTMLAttributes['class'] }>(),
  {
    align: 'center',
    sideOffset: 4,
  },
)
// 转发关闭交互（如 escapeKeyDown、pointerDownOutside）与自动聚焦事件
const emits = defineEmits<PopoverContentEmits>()

// 剥离 class 后统一转发其余定位参数与事件给底层 PopoverContent
const delegatedProps = reactiveOmit(props, 'class')

const forwarded = useForwardPropsEmits(delegatedProps, emits)
</script>

<template>
  <PopoverPortal>
    <PopoverContent
      data-slot="popover-content"
      v-bind="{ ...forwarded, ...$attrs }"
      :class="
        cn(
          'liquid-glass-popover text-popover-foreground glass-float z-50 w-72 max-w-[calc(100vw-1rem)] rounded-[20px] border-0 p-4 origin-(--reka-popover-content-transform-origin) outline-hidden',
          props.class,
        )
      "
    >
      <slot />
    </PopoverContent>
  </PopoverPortal>
</template>
