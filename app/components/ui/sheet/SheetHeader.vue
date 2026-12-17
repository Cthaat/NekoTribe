<!--
  Sheet 抽屉头部布局容器组件。
  以纵向 Flex 排布 SheetTitle 与 SheetDescription，提供统一内边距与标题间距。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

const props = defineProps<{ class?: HTMLAttributes['class'] }>()
</script>

<template>
  <div
    data-slot="sheet-header"
    :class="cn('flex flex-col gap-1.5 p-4', props.class)"
  >
    <slot />
  </div>
</template>
