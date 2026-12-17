<!--
  Sidebar 专用紧凑输入框组件，基于通用 Input 组件封装。
  覆写为适配侧边栏密度的 h-8 高度、背景色填充与无阴影样式，其余属性与事件自动透传至底层 Input。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'
import { Input } from '@/components/ui/input'

const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <Input
    data-slot="sidebar-input"
    data-sidebar="input"
    :class="cn(
      'bg-background h-8 w-full shadow-none',
      props.class,
    )"
  >
    <slot />
  </Input>
</template>
