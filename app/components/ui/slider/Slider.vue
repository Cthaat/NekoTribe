<!--
  Slider 数值滑块组件，基于 Reka-UI 的 SliderRoot / SliderTrack / SliderRange / SliderThumb 封装。
  完整透传受控数组值（modelValue）、步长、范围与键盘/指针拖拽事件，并使用 touch-none 防止移动端拖动时误触页面滚动。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import {
  SliderRange,
  SliderRoot,
  type SliderRootEmits,
  type SliderRootProps,
  SliderThumb,
  SliderTrack,
  useForwardPropsEmits,
} from 'reka-ui'
import { cn } from '@/lib/utils'

const props = defineProps<SliderRootProps & {
  class?: HTMLAttributes['class']
}>()
const emits = defineEmits<SliderRootEmits>()

// 剥离外部 class 后统一透传滑块值、min/max/step 等属性与更新事件
const delegatedProps = reactiveOmit(props, 'class')
const forwarded = useForwardPropsEmits(delegatedProps, emits)
</script>

<template>
  <SliderRoot
    data-slot="slider"
    v-bind="forwarded"
    :class="cn(
      'relative flex w-full touch-none select-none items-center data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50',
      props.class,
    )"
  >
    <!-- 滑块底轨与已选进度高亮段 -->
    <SliderTrack
      data-slot="slider-track"
      class="bg-muted relative h-1.5 w-full grow overflow-hidden rounded-full"
    >
      <SliderRange
        data-slot="slider-range"
        class="bg-primary absolute h-full"
      />
    </SliderTrack>
    <!-- 圆形拖拽手柄，悬停或键盘聚焦时呈现柔和扩散焦点环 -->
    <SliderThumb
      data-slot="slider-thumb"
      class="border-primary bg-background ring-ring/50 block size-4 rounded-full border shadow-sm transition-[color,box-shadow] hover:ring-4 focus-visible:ring-4 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-50"
    />
  </SliderRoot>
</template>
