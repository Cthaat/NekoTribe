<!--
  对话框说明文本组件（基于 Reka-UI DialogDescription 封装）
  自动与父级 DialogContent 建立 aria-describedby 关联以提升无障碍体验，统一应用次级说明文字样式并转发剩余属性。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { DialogDescription, type DialogDescriptionProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

const props = defineProps<DialogDescriptionProps & { class?: HTMLAttributes['class'] }>()

// 剔除 class 后通过 useForwardProps 响应式转发剩余 Reka-UI 属性
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <DialogDescription
    data-slot="dialog-description"
    v-bind="forwardedProps"
    :class="cn('text-muted-foreground text-sm', props.class)"
  >
    <slot />
  </DialogDescription>
</template>
