<!--
  手风琴根容器组件：封装 Reka UI 的 AccordionRoot，统一透传折叠状态、展开模式（单选/多选）及全部事件。
  上游：由业务页面或 AutoForm 等组合使用，配合 AccordionItem / AccordionTrigger / AccordionContent 构成完整折叠面板。
  下游：通过 data-slot="accordion" 暴露样式钩子，并把所有 props/emits 原样转发给底层 AccordionRoot。
-->
<script setup lang="ts">
import {
  AccordionRoot,
  type AccordionRootEmits,
  type AccordionRootProps,
  useForwardPropsEmits,
} from 'reka-ui'

// 接收 Reka UI AccordionRoot 全部属性与事件（如 type、collapsible、modelValue）
const props = defineProps<AccordionRootProps>()
const emits = defineEmits<AccordionRootEmits>()

// 将 props 与 emits 合并为可直接 v-bind 到根节点的响应式透传对象
const forwarded = useForwardPropsEmits(props, emits)
</script>

<template>
  <AccordionRoot data-slot="accordion" v-bind="forwarded">
    <slot />
  </AccordionRoot>
</template>
