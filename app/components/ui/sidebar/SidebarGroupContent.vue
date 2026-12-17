<!--
  Sidebar 分组内容承载容器。
  位于 SidebarGroupLabel 下方，用于包裹该分组内的 SidebarMenu 或自定义控件并统一基础字号。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <div
    data-slot="sidebar-group-content"
    data-sidebar="group-content"
    :class="cn('w-full text-sm', props.class)"
  >
    <slot />
  </div>
</template>
