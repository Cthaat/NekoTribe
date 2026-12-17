<!--
  Sidebar 顶部栏折叠/展开触发按钮组件，基于通用 Button（ghost / icon 变体）封装。
  点击调用 useSidebar().toggleSidebar 切换桌面折叠态或移动端抽屉，并提供国际化 sr-only 读屏标签。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { PanelLeft } from 'lucide-vue-next'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { useSidebar } from './utils'

const props = defineProps<{
  class?: HTMLAttributes['class']
}>()

// 绑定侧边栏上下文的切换动作及国际化无障碍文案
const { toggleSidebar } = useSidebar()
const { t } = useAppLocale()
</script>

<template>
  <Button
    data-sidebar="trigger"
    data-slot="sidebar-trigger"
    variant="ghost"
    size="icon"
    :class="cn('h-7 w-7', props.class)"
    @click="toggleSidebar"
  >
    <PanelLeft />
    <span class="sr-only">{{ t('common.toggleSidebar') }}</span>
  </Button>
</template>
