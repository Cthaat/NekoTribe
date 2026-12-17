<!--
  Sidebar 边缘可点击折叠导轨组件。
  贴合侧边栏外边缘渲染一条 16px 宽隐形热区（悬停时高亮 2px 边线），根据停靠方位与展开态切换水平缩放光标，点击触发 toggleSidebar。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'
import { useSidebar } from './utils'

const props = defineProps<{
  class?: HTMLAttributes['class']
}>()

// 复用上下文切换逻辑，并加载国际化无障碍提示文案
const { toggleSidebar } = useSidebar()
const { t } = useAppLocale()
</script>

<template>
  <!-- tabindex="-1" 避免干扰键盘 Tab 顺序（键盘用户通过 SidebarTrigger 或快捷键切换） -->
  <button
    data-sidebar="rail"
    data-slot="sidebar-rail"
    :aria-label="t('common.toggleSidebar')"
    :tabindex="-1"
    :title="t('common.toggleSidebar')"
    :class="cn(
      'hover:after:bg-sidebar-border absolute inset-y-0 z-20 hidden w-4 -translate-x-1/2 transition-all ease-linear group-data-[side=left]:-right-4 group-data-[side=right]:left-0 after:absolute after:inset-y-0 after:left-1/2 after:w-[2px] sm:flex',
      'in-data-[side=left]:cursor-w-resize in-data-[side=right]:cursor-e-resize',
      '[[data-side=left][data-state=collapsed]_&]:cursor-e-resize [[data-side=right][data-state=collapsed]_&]:cursor-w-resize',
      'hover:group-data-[collapsible=offcanvas]:bg-sidebar group-data-[collapsible=offcanvas]:translate-x-0 group-data-[collapsible=offcanvas]:after:left-full',
      '[[data-side=left][data-collapsible=offcanvas]_&]:-right-2',
      '[[data-side=right][data-collapsible=offcanvas]_&]:-left-2',
      props.class,
    )"
    @click="toggleSidebar"
  >
    <slot />
  </button>
</template>
