<!--
  可折叠面板触发器组件（基于 Reka-UI CollapsibleTrigger 封装）
  透传全部 CollapsibleTriggerProps（支持 asChild 等），点击时自动切换父级 Collapsible 的展开状态并维护 aria-expanded。
-->
<script setup lang="ts">
import { CollapsibleTrigger, type CollapsibleTriggerProps } from 'reka-ui'

// 透传全部 Reka-UI CollapsibleTrigger 原生属性
const props = defineProps<CollapsibleTriggerProps>()
</script>

<template>
  <CollapsibleTrigger
    data-slot="collapsible-trigger"
    v-bind="props"
  >
    <slot />
  </CollapsibleTrigger>
</template>
