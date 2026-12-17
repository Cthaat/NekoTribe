<!--
  可拖拽面板分割手柄（ResizableHandle），基于 Reka UI `SplitterResizeHandle` 封装。
  在 1px 分割线外通过 `after:` 伪元素扩展可点击热区以改善指针抓取手感；
  自动响应 `data-[orientation=vertical]` 切换横/竖布局及旋转手柄图标，传入 `withHandle` 时在中心渲染握持胶囊。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { GripVertical } from 'lucide-vue-next'
import { SplitterResizeHandle, type SplitterResizeHandleEmits, type SplitterResizeHandleProps, useForwardPropsEmits } from 'reka-ui'
import { cn } from '@/lib/utils'

// 扩展自定义样式类与可见拖拽握柄开关 withHandle，其余参数交由 Reka UI 控制禁用及拖拽行为
const props = defineProps<SplitterResizeHandleProps & { class?: HTMLAttributes['class'], withHandle?: boolean }>()
// 转发拖拽中状态变更事件（如 dragging）
const emits = defineEmits<SplitterResizeHandleEmits>()

// 剥离样式及握柄开关字段后转发剩余 props 与 emits
const delegatedProps = reactiveOmit(props, 'class', 'withHandle')
const forwarded = useForwardPropsEmits(delegatedProps, emits)
</script>

<template>
  <SplitterResizeHandle
    data-slot="resizable-handle"
    v-bind="forwarded"
    :class="cn('bg-border focus-visible:ring-ring relative flex w-px items-center justify-center after:absolute after:inset-y-0 after:left-1/2 after:w-1 after:-translate-x-1/2 focus-visible:ring-1 focus-visible:ring-offset-1 focus-visible:outline-hidden data-[orientation=vertical]:h-px data-[orientation=vertical]:w-full data-[orientation=vertical]:after:left-0 data-[orientation=vertical]:after:h-1 data-[orientation=vertical]:after:w-full data-[orientation=vertical]:after:-translate-y-1/2 data-[orientation=vertical]:after:translate-x-0 [&[data-orientation=vertical]>div]:rotate-90', props.class)"
  >
    <template v-if="props.withHandle">
      <div class="bg-border z-10 flex h-4 w-3 items-center justify-center rounded-xs border">
        <GripVertical class="size-2.5" />
      </div>
    </template>
  </SplitterResizeHandle>
</template>
