<!--
  头像图片组件（AvatarImage）：封装 Reka UI 的 AvatarImage，强制等比正方形铺满容器（aspect-square size-full）。
  状态联动：图片加载状态由底层 Reka UI 上报给父级 AvatarRoot，加载失败时自动切换展示 AvatarFallback。
-->
<script setup lang="ts">
import type { AvatarImageProps } from 'reka-ui'
import { AvatarImage } from 'reka-ui'

// 原样透传 Reka UI AvatarImageProps（如 src、alt、referrerPolicy 等）
const props = defineProps<AvatarImageProps>()
</script>

<template>
  <AvatarImage
    data-slot="avatar-image"
    v-bind="props"
    class="aspect-square size-full"
  >
    <slot />
  </AvatarImage>
</template>
