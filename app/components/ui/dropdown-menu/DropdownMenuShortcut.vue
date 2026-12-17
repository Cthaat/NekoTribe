<!--
  下拉菜单快捷键提示组件（DropdownMenuShortcut）
  纯展示辅助元素，借助 ml-auto 自动推至菜单项右侧，以小号宽字距柔和字体呈现键盘快捷键说明。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

// 接收外部附加样式类名，与默认右侧快捷键排版样式合并
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <span
    data-slot="dropdown-menu-shortcut"
    :class="cn('text-muted-foreground ml-auto text-xs tracking-widest', props.class)"
  >
    <slot />
  </span>
</template>
