<!--
  Sheet 抽屉页脚布局容器组件。
  利用 mt-auto 将操作按钮区自动推至纵向 Flex 抽屉底部，适合放置确认/取消等底部操作组。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

const props = defineProps<{ class?: HTMLAttributes['class'] }>()
</script>

<template>
  <div
    data-slot="sheet-footer"
    :class="cn('mt-auto flex flex-col gap-2 p-4', props.class)
    "
  >
    <slot />
  </div>
</template>
