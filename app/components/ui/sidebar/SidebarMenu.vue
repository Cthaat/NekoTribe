<!--
  Sidebar 一级菜单列表容器（<ul>）。
  以纵向 Flex 编排多个 SidebarMenuItem，统一菜单项垂直间距与防横向溢出约束（min-w-0）。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <ul
    data-slot="sidebar-menu"
    data-sidebar="menu"
    :class="cn('flex w-full min-w-0 flex-col gap-1', props.class)"
  >
    <slot />
  </ul>
</template>
