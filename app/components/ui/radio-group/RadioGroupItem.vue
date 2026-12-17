<!--
  单个圆形单选框（RadioGroupItem），基于 Reka UI `RadioGroupItem` 与 `RadioGroupIndicator` 封装。
  内置聚焦高亮环、表单错误态（`aria-invalid`）与禁用态样式；选中时通过 `RadioGroupIndicator`
  在圆环几何中心渲染主题色实心圆点（`CircleIcon`）。
-->
<script setup lang="ts">
import type { RadioGroupItemProps } from 'reka-ui'
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { CircleIcon } from 'lucide-vue-next'
import {
  RadioGroupIndicator,
  RadioGroupItem,

  useForwardProps,
} from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收单选项 value、disabled 等属性及外部扩展样式类
const props = defineProps<RadioGroupItemProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 并响应式转发剩余属性给底层 RadioGroupItem
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <RadioGroupItem
    data-slot="radio-group-item"
    v-bind="forwardedProps"
    :class="
      cn(
        'border-input text-primary focus-visible:border-ring focus-visible:ring-ring/50 aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive dark:bg-input/30 aspect-square size-4 shrink-0 rounded-full border shadow-xs transition-[color,box-shadow] outline-none focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50',
        props.class,
      )
    "
  >
    <RadioGroupIndicator
      data-slot="radio-group-indicator"
      class="relative flex items-center justify-center"
    >
      <CircleIcon class="fill-primary absolute top-1/2 left-1/2 size-2 -translate-x-1/2 -translate-y-1/2" />
    </RadioGroupIndicator>
  </RadioGroupItem>
</template>
