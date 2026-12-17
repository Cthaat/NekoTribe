<!--
  单选按钮组容器（RadioGroup），基于 Reka UI `RadioGroupRoot` 封装。
  默认采用 `grid gap-3` 纵向排布内部 `RadioGroupItem`，由 Reka UI 统一管理单选互斥、
  键盘方向键切换与表单隐藏域提交，并转发 `v-model` 双向绑定。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { RadioGroupRoot, type RadioGroupRootEmits, type RadioGroupRootProps, useForwardPropsEmits } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收单选组受控值、禁用、必填、排列方向等属性与外部样式类
const props = defineProps<RadioGroupRootProps & { class?: HTMLAttributes['class'] }>()
// 转发选中值变更事件（update:modelValue）
const emits = defineEmits<RadioGroupRootEmits>()

// 剥离 class 后统一转发 props 与 emits 至 RadioGroupRoot
const delegatedProps = reactiveOmit(props, 'class')

const forwarded = useForwardPropsEmits(delegatedProps, emits)
</script>

<template>
  <RadioGroupRoot
    data-slot="radio-group"
    :class="cn('grid gap-3', props.class)"
    v-bind="forwarded"
  >
    <slot />
  </RadioGroupRoot>
</template>
