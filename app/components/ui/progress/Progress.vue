<!--
  线性进度条组件（Progress），基于 Reka UI `ProgressRoot` 与 `ProgressIndicator` 封装。
  接收百分比进度 `modelValue`（0~100，默认 0），通过水平位移 `translateX(-(100 - value)%)` 驱动填充条，
  以合成层变换代替宽度回流，并提供 Reka UI 原生 `role="progressbar"` 无障碍语义。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import {
  ProgressIndicator,
  ProgressRoot,
  type ProgressRootProps,
} from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收 Reka UI 进度条属性（modelValue、max、getValueLabel 等），默认进度归零
const props = withDefaults(
  defineProps<ProgressRootProps & { class?: HTMLAttributes['class'] }>(),
  {
    modelValue: 0,
  },
)

// 剥离 class，仅将语义及范围属性透传给 ProgressRoot
const delegatedProps = reactiveOmit(props, 'class')
</script>

<template>
  <ProgressRoot
    data-slot="progress"
    v-bind="delegatedProps"
    :class="
      cn(
        'bg-primary/20 relative h-2 w-full overflow-hidden rounded-full',
        props.class,
      )
    "
  >
    <ProgressIndicator
      data-slot="progress-indicator"
      class="bg-primary h-full w-full flex-1 transition-all"
      :style="`transform: translateX(-${100 - (props.modelValue ?? 0)}%);`"
    />
  </ProgressRoot>
</template>
