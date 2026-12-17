<!--
  Sidebar 菜单加载态骨架屏占位组件，组合通用 Skeleton 组件构建。
  可选渲染前置图标占位块，并为文本骨架条在 50%~89% 之间生成随机宽度，使多条骨架呈现自然层次感。
-->
<script setup lang="ts">
import { computed, type HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'
import { Skeleton } from '@/components/ui/skeleton'

const props = defineProps<{
  showIcon?: boolean
  class?: HTMLAttributes['class']
}>()

// 生成 50%~89% 的随机最大宽度百分比并注入 CSS 变量，避免多行骨架等长显呆板
const width = computed(() => {
  return `${Math.floor(Math.random() * 40) + 50}%`
})
</script>

<template>
  <div
    data-slot="sidebar-menu-skeleton"
    data-sidebar="menu-skeleton"
    :class="cn('flex h-8 items-center gap-2 rounded-md px-2', props.class)"
  >
    <!-- 可选菜单图标骨架块 -->
    <Skeleton
      v-if="showIcon"
      class="size-4 rounded-md"
      data-sidebar="menu-skeleton-icon"
    />

    <!-- 随机宽度的菜单标签文本骨架块 -->
    <Skeleton
      class="h-4 max-w-(--skeleton-width) flex-1"
      data-sidebar="menu-skeleton-text"
      :style="{ '--skeleton-width': width }"
    />
  </div>
</template>
