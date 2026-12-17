<!--
  Tabs 选项卡标签栏容器组件，基于 Reka-UI 的 TabsList 与 TabsIndicator 封装。
  内置绝对定位的滑动胶囊指示器（tabs-pill），随激活页签平滑平移与缩放，呈现类分段控件（Segmented Control）的物理滑动质感。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { TabsIndicator, TabsList, type TabsListProps } from 'reka-ui'
import { cn } from '@/lib/utils'

const props = defineProps<TabsListProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 后透传 loop 等 TabsListProps
const delegatedProps = reactiveOmit(props, 'class')
</script>

<template>
  <TabsList
    data-slot="tabs-list"
    v-bind="delegatedProps"
    :class="cn(
      'relative bg-muted text-muted-foreground inline-flex h-9 w-fit items-center justify-center rounded-lg p-[3px]',
      props.class,
    )"
  >
    <!-- 装饰性滑块指示层（aria-hidden），自动追踪当前激活 TabsTrigger 的几何位置与尺寸 -->
    <TabsIndicator aria-hidden="true" class="tabs-pill absolute rounded-[inherit] bg-background shadow-sm" />
    <slot />
  </TabsList>
</template>
