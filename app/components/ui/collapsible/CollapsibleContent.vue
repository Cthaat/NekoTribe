<!--
  可折叠面板内容区组件（基于 Reka-UI CollapsibleContent 封装）
  直接透传全部 CollapsibleContentProps，负责根据父级 Collapsible 的展开状态控制内容显隐与可访问性属性。
-->
<script setup lang="ts">
import { CollapsibleContent, type CollapsibleContentProps } from 'reka-ui'

// 透传全部 Reka-UI CollapsibleContent 原生属性（如 forceMount）
const props = defineProps<CollapsibleContentProps>()
</script>

<template>
  <CollapsibleContent
    data-slot="collapsible-content"
    v-bind="props"
  >
    <slot />
  </CollapsibleContent>
</template>
