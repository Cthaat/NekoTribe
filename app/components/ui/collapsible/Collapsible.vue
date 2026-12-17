<!--
  可折叠面板根组件（基于 Reka-UI CollapsibleRoot 封装）
  透传展开/收起受控状态与事件，并通过默认作用域插槽向调用方暴露当前 open 状态，
  便于外部触发器或图标随折叠状态联动切换。
-->
<script setup lang="ts">
import type { CollapsibleRootEmits, CollapsibleRootProps } from 'reka-ui'
import { CollapsibleRoot, useForwardPropsEmits } from 'reka-ui'

const props = defineProps<CollapsibleRootProps>()
const emits = defineEmits<CollapsibleRootEmits>()

// 响应式合并并转发所有 CollapsibleRoot 属性与状态变更事件
const forwarded = useForwardPropsEmits(props, emits)
</script>

<template>
  <CollapsibleRoot
    v-slot="{ open }"
    data-slot="collapsible"
    v-bind="forwarded"
  >
    <slot :open="open" />
  </CollapsibleRoot>
</template>
