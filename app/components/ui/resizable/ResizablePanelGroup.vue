<!--
  可缩放分栏容器组（ResizablePanelGroup），基于 Reka UI `SplitterGroup` 封装。
  统筹内部多个 `ResizablePanel` 与 `ResizableHandle` 的比例分配与持久化布局（autoSaveId），
  根据 `direction` 驱动的 `data-[orientation=vertical]` 自动在水平/垂直弹性布局间切换。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { SplitterGroup, type SplitterGroupEmits, type SplitterGroupProps, useForwardPropsEmits } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收分栏方向（direction）、布局持久化标识等属性与外部样式类
const props = defineProps<SplitterGroupProps & { class?: HTMLAttributes['class'] }>()
// 转发整体分栏比例变更事件（layout）
const emits = defineEmits<SplitterGroupEmits>()

// 剥离 class 后统一转发其余 props 与 emits 至 SplitterGroup
const delegatedProps = reactiveOmit(props, 'class')

const forwarded = useForwardPropsEmits(delegatedProps, emits)
</script>

<template>
  <SplitterGroup
    data-slot="resizable-panel-group"
    v-bind="forwarded"
    :class="cn('flex h-full w-full data-[orientation=vertical]:flex-col', props.class)"
  >
    <slot />
  </SplitterGroup>
</template>
