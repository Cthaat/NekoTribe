<!--
  自定义滚动区域容器（ScrollArea），基于 Reka UI `ScrollAreaRoot`、`ScrollAreaViewport` 与 `ScrollAreaCorner` 封装。
  在保持原生滚动体验与键盘聚焦可达性的同时替换为统一视觉的悬浮滚动条（默认挂载纵向 `ScrollBar`），
  视口显式添加 `min-w-0` 防止弹性容器内长内容撑爆横向宽度，并继承父级圆角裁切。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import {
  ScrollAreaCorner,
  ScrollAreaRoot,
  type ScrollAreaRootProps,
  ScrollAreaViewport,
} from 'reka-ui'
import { cn } from '@/lib/utils'
import ScrollBar from './ScrollBar.vue'

// 接收 Reka UI 滚动区配置（type、scrollHideDelay、dir 等）与外部样式类
const props = defineProps<ScrollAreaRootProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class，仅将原生滚动控制属性透传给 ScrollAreaRoot
const delegatedProps = reactiveOmit(props, 'class')
</script>

<template>
  <ScrollAreaRoot
    data-slot="scroll-area"
    v-bind="delegatedProps"
    :class="cn('relative overflow-hidden', props.class)"
  >
    <ScrollAreaViewport
      data-slot="scroll-area-viewport"
      class="focus-visible:ring-ring/50 size-full min-w-0 rounded-[inherit] transition-[color,box-shadow] outline-none focus-visible:ring-[3px] focus-visible:outline-1"
    >
      <slot />
    </ScrollAreaViewport>
    <ScrollBar />
    <ScrollAreaCorner />
  </ScrollAreaRoot>
</template>
