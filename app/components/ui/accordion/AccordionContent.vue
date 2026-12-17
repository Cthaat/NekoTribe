<!--
  手风琴展开内容区组件：封装 Reka UI 的 AccordionContent，负责折叠/展开高度过渡动画与内容区内边距。
  关键设计：外层容器固定 overflow-hidden 及 data-[state=open/closed] 动画类，外部传入的 class 通过 reactiveOmit 剥离后
  仅作用于内层内容包裹 div，避免自定义内边距或布局类干扰折叠高度计算。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { AccordionContent, type AccordionContentProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 扩展 AccordionContentProps 以支持外部自定义内层容器 class
const props = defineProps<AccordionContentProps & { class?: HTMLAttributes['class'] }>()

// 剔除 class，避免其直接覆盖外层动画容器的 overflow-hidden 与过渡类
const delegatedProps = reactiveOmit(props, 'class')
</script>

<template>
  <AccordionContent
    data-slot="accordion-content"
    v-bind="delegatedProps"
    class="data-[state=closed]:animate-accordion-up data-[state=open]:animate-accordion-down overflow-hidden text-sm"
  >
    <div :class="cn('pt-0 pb-4', props.class)">
      <slot />
    </div>
  </AccordionContent>
</template>
