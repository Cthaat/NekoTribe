<!--
  头像根容器组件（Avatar）：封装 Reka UI 的 AvatarRoot，提供固定圆形裁切（rounded-full overflow-hidden）与图片加载状态协调上下文。
  搭配约定：内部按需组合 AvatarImage 与 AvatarFallback，由 AvatarRoot 管理加载成功与失败回退的显隐切换。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { AvatarRoot } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收外部尺寸/边框覆盖类，与默认 size-8 圆形裁剪类经 cn() 合并
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <AvatarRoot
    data-slot="avatar"
    :class="cn('relative flex size-8 shrink-0 overflow-hidden rounded-full', props.class)"
  >
    <slot />
  </AvatarRoot>
</template>
