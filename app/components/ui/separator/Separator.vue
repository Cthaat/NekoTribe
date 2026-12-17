<!--
  通用视觉/语义分隔线组件，基于 Reka-UI 的 Separator 封装。
  默认渲染水平装饰性分隔线（decorative=true 时忽略屏幕阅读器播报），通过 data-orientation 自动切换水平/垂直 1px 尺寸。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { Separator, type SeparatorProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 默认采用水平装饰性分隔，避免纯布局分割线产生多余的 ARIA separator 语义节点
const props = withDefaults(defineProps<
  SeparatorProps & { class?: HTMLAttributes['class'] }
>(), {
  orientation: 'horizontal',
  decorative: true,
})

// 剥离外部 class，仅将方向与无障碍属性透传给 Reka-UI Separator
const delegatedProps = reactiveOmit(props, 'class')
</script>

<template>
  <Separator
    data-slot="separator-root"
    v-bind="delegatedProps"
    :class="
      cn(
        `bg-border shrink-0 data-[orientation=horizontal]:h-px data-[orientation=horizontal]:w-full data-[orientation=vertical]:h-full data-[orientation=vertical]:w-px`,
        props.class,
      )
    "
  />
</template>
