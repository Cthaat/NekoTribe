<!--
  手风琴单个折叠项容器：封装 Reka UI 的 AccordionItem，承载单条可折叠项的 value 标识与底部边框分割样式。
  上游：作为 Accordion 的直接子项，内部通常包含 AccordionTrigger 与 AccordionContent。
  下游：使用 reactiveOmit 剥离 class 后通过 useForwardProps 转发其余属性，保留末尾项隐藏底边框（last:border-b-0）规则。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { AccordionItem, type AccordionItemProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收单个折叠项所需的 value、disabled 等属性及可选自定义样式类
const props = defineProps<AccordionItemProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 以便后续通过 cn() 与默认底边框类安全合并
const delegatedProps = reactiveOmit(props, 'class')

// 生成稳定的转发属性对象供 AccordionItem 绑定
const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <AccordionItem
    data-slot="accordion-item"
    v-bind="forwardedProps"
    :class="cn('border-b last:border-b-0', props.class)"
  >
    <slot />
  </AccordionItem>
</template>
