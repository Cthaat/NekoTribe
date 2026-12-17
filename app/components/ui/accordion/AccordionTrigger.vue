<!--
  手风琴折叠触发器组件：组合 Reka UI 的 AccordionHeader 与 AccordionTrigger，提供无障碍标题语义与展开旋转指示器。
  交互与样式契约：展开时依据 data-state="open" 将直接子级 svg 旋转 180°；提供默认插槽放置标题文本，
  并通过具名插槽 #icon 允许调用方替换默认的 ChevronDown 箭头图标。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { ChevronDown } from 'lucide-vue-next'
import {
  AccordionHeader,
  AccordionTrigger,
  type AccordionTriggerProps,
} from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收触发器基础属性与外部自定义样式类
const props = defineProps<AccordionTriggerProps & { class?: HTMLAttributes['class'] }>()

// 剔除 class，确保外部类经 cn() 与焦点环、禁用态、旋转选择器等基础类合并
const delegatedProps = reactiveOmit(props, 'class')
</script>

<template>
  <AccordionHeader class="flex">
    <AccordionTrigger
      data-slot="accordion-trigger"
      v-bind="delegatedProps"
      :class="
        cn(
          'focus-visible:border-ring focus-visible:ring-ring/50 flex flex-1 items-start justify-between gap-4 rounded-md py-4 text-left text-sm font-medium transition-all outline-none hover:underline focus-visible:ring-[3px] disabled:pointer-events-none disabled:opacity-50 [&[data-state=open]>svg]:rotate-180',
          props.class,
        )
      "
    >
      <slot />
      <slot name="icon">
        <ChevronDown
          class="text-muted-foreground pointer-events-none size-4 shrink-0 translate-y-0.5 transition-transform duration-200"
        />
      </slot>
    </AccordionTrigger>
  </AccordionHeader>
</template>
