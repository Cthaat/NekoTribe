<!--
  Tabs 选项卡根容器组件，基于 Reka-UI 的 TabsRoot 封装。
  维护激活页签受控/非受控状态及无障碍键盘方向切换上下文，纵向排列 TabsList 与对应 TabsContent 面板。
-->
<script setup lang="ts">
import type { TabsRootEmits, TabsRootProps } from 'reka-ui'
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { TabsRoot, useForwardPropsEmits } from 'reka-ui'
import { cn } from '@/lib/utils'

const props = defineProps<TabsRootProps & { class?: HTMLAttributes['class'] }>()
const emits = defineEmits<TabsRootEmits>()

// 剥离 class 后将 modelValue / defaultValue / orientation 等属性与事件完整透传给 TabsRoot
const delegatedProps = reactiveOmit(props, 'class')
const forwarded = useForwardPropsEmits(delegatedProps, emits)
</script>

<template>
  <TabsRoot
    data-slot="tabs"
    v-bind="forwarded"
    :class="cn('flex flex-col gap-2', props.class)"
  >
    <slot />
  </TabsRoot>
</template>
