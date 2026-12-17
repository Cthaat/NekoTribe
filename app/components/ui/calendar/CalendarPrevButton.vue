<!--
  日历“上一月”翻页按钮组件（基于 Reka-UI CalendarPrev 封装）
  复用 buttonVariants({ variant: 'outline' }) 外观并绝对定位在 CalendarHeader 左侧，
  默认渲染 ChevronLeft 图标，支持通过默认插槽覆盖图标并透传全部 Reka-UI 属性。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { ChevronLeft } from 'lucide-vue-next'
import { CalendarPrev, type CalendarPrevProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'
import { buttonVariants } from '@/components/ui/button'

const props = defineProps<CalendarPrevProps & { class?: HTMLAttributes['class'] }>()

// 剥离外部 class 避免与 buttonVariants 合并样式冲突，其余属性响应式转发给 CalendarPrev
const delegatedProps = reactiveOmit(props, 'class')

const forwardedProps = useForwardProps(delegatedProps)
</script>

<template>
  <CalendarPrev
    data-slot="calendar-prev-button"
    :class="cn(
      buttonVariants({ variant: 'outline' }),
      'absolute left-1',
      'size-7 bg-transparent p-0 opacity-50 hover:opacity-100',
      props.class,
    )"
    v-bind="forwardedProps"
  >
    <slot>
      <ChevronLeft class="size-4" />
    </slot>
  </CalendarPrev>
</template>
