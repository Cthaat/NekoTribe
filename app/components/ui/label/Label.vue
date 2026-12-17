<!--
  表单控件标签原语组件（基于 Reka-UI Label 封装）
  透传 for 等原生属性并剥离 class 经 cn 合并；通过 group-data-[disabled=true] 与 peer-disabled 修饰符
  在父组或相邻输入控件禁用时自动置灰并切换禁用光标。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { Label, type LabelProps } from 'reka-ui'
import { cn } from '@/lib/utils'

const props = defineProps<LabelProps & { class?: HTMLAttributes['class'] }>()

// 剥离外部 class 交由 cn 合并，其余原生 Label 属性（如 for）透传给底层 Reka-UI Label
const delegatedProps = reactiveOmit(props, 'class')
</script>

<template>
  <Label
    data-slot="label"
    v-bind="delegatedProps"
    :class="
      cn(
        'flex items-center gap-2 text-sm leading-none font-medium select-none group-data-[disabled=true]:pointer-events-none group-data-[disabled=true]:opacity-50 peer-disabled:cursor-not-allowed peer-disabled:opacity-50',
        props.class,
      )
    "
  >
    <slot />
  </Label>
</template>
