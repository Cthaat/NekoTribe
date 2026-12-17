<!--
  Sidebar 专用分组分隔线组件，基于通用 Separator 封装。
  使用侧边栏专属边框色令牌（bg-sidebar-border）与水平外边距（mx-2），用于区分不同导航分组。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'
import { Separator } from '@/components/ui/separator'

const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <Separator
    data-slot="sidebar-separator"
    data-sidebar="separator"
    :class="cn('bg-sidebar-border mx-2 w-auto', props.class)"
  >
    <slot />
  </Separator>
</template>
