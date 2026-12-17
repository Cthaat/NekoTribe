<!--
  头像回退占位组件（AvatarFallback）：封装 Reka UI 的 AvatarFallback，在 AvatarImage 尚未加载完成或加载失败时显示。
  实现要点：通过 reactiveOmit 剥离 class 后透传 delayMs 等属性给底层组件，默认渲染居中圆形占位背景（bg-muted）。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { AvatarFallback, type AvatarFallbackProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收 AvatarFallbackProps（如 delayMs）及外部样式覆盖类
const props = defineProps<AvatarFallbackProps & { class?: HTMLAttributes['class'] }>()

// 剔除 class，避免其直接透传覆盖下方 cn() 合并后的居中圆形占位样式
const delegatedProps = reactiveOmit(props, 'class')
</script>

<template>
  <AvatarFallback
    data-slot="avatar-fallback"
    v-bind="delegatedProps"
    :class="cn('bg-muted flex size-full items-center justify-center rounded-full', props.class)"
  >
    <slot />
  </AvatarFallback>
</template>
