<!--
  Tabs 选项卡内容面板组件，基于 Reka-UI 的 TabsContent 封装。
  根据所属 value 与 Tabs 根组件激活值匹配显隐，自动处理 role="tabpanel" 关联并清除默认焦点外框。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { TabsContent, type TabsContentProps } from 'reka-ui'
import { cn } from '@/lib/utils'

const props = defineProps<TabsContentProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 后透传 value / forceMount 等 TabsContentProps
const delegatedProps = reactiveOmit(props, 'class')
</script>

<template>
  <TabsContent
    data-slot="tabs-content"
    :class="cn('flex-1 outline-none', props.class)"
    v-bind="delegatedProps"
  >
    <slot />
  </TabsContent>
</template>
