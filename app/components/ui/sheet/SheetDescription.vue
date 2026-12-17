<!--
  Sheet 抽屉辅助描述文本组件，基于 Reka-UI 的 DialogDescription 封装。
  自动与 SheetContent 建立 aria-describedby 关联，提供弱化色小号说明排版。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { DialogDescription, type DialogDescriptionProps } from 'reka-ui'
import { cn } from '@/lib/utils'

const props = defineProps<DialogDescriptionProps & { class?: HTMLAttributes['class'] }>()

// 剔除 class 后透传其余属性，由 cn 合并默认辅助文本样式
const delegatedProps = reactiveOmit(props, 'class')
</script>

<template>
  <DialogDescription
    data-slot="sheet-description"
    :class="cn('text-muted-foreground text-sm', props.class)"
    v-bind="delegatedProps"
  >
    <slot />
  </DialogDescription>
</template>
