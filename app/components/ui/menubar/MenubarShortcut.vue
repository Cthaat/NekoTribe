<!--
  菜单项快捷键提示标签（MenubarShortcut），纯视觉展示组件。
  置于 `MenubarItem` 尾部，通过 `ml-auto` 自动推至菜单行最右侧并以弱化色、宽字距显示快捷键组合。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

// 仅接受外部样式类覆盖，与默认右对齐快捷键排版样式合并
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <span
    data-slot="menubar-shortcut"
    :class="cn('text-muted-foreground ml-auto text-xs tracking-widest', props.class)"
  >
    <slot />
  </span>
</template>
