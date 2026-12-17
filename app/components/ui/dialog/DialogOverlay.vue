<!--
  对话框全屏背景遮罩层组件（基于 Reka-UI DialogOverlay 封装）
  覆盖整个视口并施加轻度背景模糊（backdrop-blur-[2px]）与明暗主题适配的半透明暗幕，
  随 Reka-UI data-[state=open|closed] 状态触发淡入淡出过渡动画。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { DialogOverlay, type DialogOverlayProps } from 'reka-ui'
import { cn } from '@/lib/utils'

const props = defineProps<DialogOverlayProps & { class?: HTMLAttributes['class'] }>()

// 剔除 class 以交由 cn 合并，其余原生遮罩属性透传给 DialogOverlay
const delegatedProps = reactiveOmit(props, 'class')
</script>

<template>
  <DialogOverlay
    data-slot="dialog-overlay"
    v-bind="delegatedProps"
    :class="cn('data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] dark:bg-black/60', props.class)"
  >
    <slot />
  </DialogOverlay>
</template>
