<!--
  Sidebar 单个菜单项容器（<li>）。
  提供命名分组 group/menu-item 与 relative 定位上下文，支撑内部按钮、徽章及悬停显隐操作按钮的联动。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <li data-slot="sidebar-menu-item" data-sidebar="menu-item" :class="cn('group/menu-item relative', props.class)">
    <slot />
  </li>
</template>
