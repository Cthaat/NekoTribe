<!--
  Sheet 抽屉全屏遮罩层组件，基于 Reka-UI 的 DialogOverlay 封装。
  作为 SheetContent 的背景蒙层，提供半透明深色底幕与轻微背景模糊（backdrop-blur），并响应开关态淡入淡出。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { DialogOverlay, type DialogOverlayProps } from 'reka-ui'
import { cn } from '@/lib/utils'

const props = defineProps<DialogOverlayProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 后透传给 DialogOverlay，以便外部覆盖遮罩层级或透明度
const delegatedProps = reactiveOmit(props, 'class')
</script>

<template>
  <DialogOverlay
    data-slot="sheet-overlay"
    :class="cn('data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] dark:bg-black/60', props.class)"
    v-bind="delegatedProps"
  >
    <slot />
  </DialogOverlay>
</template>
