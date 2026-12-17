<!--
  气泡弹窗根容器（Popover），基于 Reka UI `PopoverRoot` 封装。
  管理气泡浮层的展开/收起状态（支持 `v-model:open`）与模态聚焦上下文，
  透传全部 props 与 emits 给底层组件并通过默认插槽组织触发器与浮层内容。
-->
<script setup lang="ts">
import type { PopoverRootEmits, PopoverRootProps } from 'reka-ui'
import { PopoverRoot, useForwardPropsEmits } from 'reka-ui'

// 透传 Reka UI PopoverRoot 属性（如 open、defaultOpen、modal）与 update:open 事件
const props = defineProps<PopoverRootProps>()
const emits = defineEmits<PopoverRootEmits>()

const forwarded = useForwardPropsEmits(props, emits)
</script>

<template>
  <PopoverRoot
    data-slot="popover"
    v-bind="forwarded"
  >
    <slot />
  </PopoverRoot>
</template>
