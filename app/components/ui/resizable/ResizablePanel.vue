<!--
  可缩放分栏面板项（ResizablePanel），基于 Reka UI `SplitterPanel` 封装。
  置于 `ResizablePanelGroup` 中，用于配置单个分栏的默认尺寸、最小/最大比例与折叠阈值，
  并完整透传折叠、展开与尺寸变更事件。
-->
<script setup lang="ts">
import type { SplitterPanelEmits, SplitterPanelProps } from 'reka-ui'
import { SplitterPanel, useForwardPropsEmits } from 'reka-ui'

// 透传分栏尺寸约束属性（defaultSize、minSize、maxSize、collapsible 等）及 resize/collapse/expand 事件
const props = defineProps<SplitterPanelProps>()
const emits = defineEmits<SplitterPanelEmits>()

const forwarded = useForwardPropsEmits(props, emits)
</script>

<template>
  <SplitterPanel
    data-slot="resizable-panel"
    v-bind="forwarded"
  >
    <slot />
  </SplitterPanel>
</template>
