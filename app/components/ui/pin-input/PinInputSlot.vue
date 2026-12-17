<!--
  单个验证码输入格（PinInputSlot），基于 Reka UI `PinInputInput` 封装。
  采用等宽数字字体（`font-mono tabular-nums`）与独立 10px 圆角卡片风格；
  自动汇聚自身 `invalid`、父级 `PinInputGroup` 注入态及透传 `aria-invalid` 三处错误源，
  统一同步无障碍属性与错误态高亮边框/背景。
-->
<script setup lang="ts">
import { computed, inject, useAttrs, type HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { PinInputInput, type PinInputInputProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'
import { PIN_INPUT_INVALID_KEY } from './index'

// 接收单个输入格索引等 Reka UI 参数，并扩展样式类与单元格级 invalid 标志
const props = defineProps<PinInputInputProps & {
  class?: HTMLAttributes['class']
  invalid?: boolean
}>()

// 读取透传的原生属性（用于识别调用方直接传入的 aria-invalid）
const attrs = useAttrs()
// 剥离 class 与 invalid 后转发给底层 PinInputInput
const delegatedProps = reactiveOmit(props, 'class', 'invalid')
const forwardedProps = useForwardProps(delegatedProps)
// 订阅来自 PinInputGroup 的整组校验错误状态，独立使用时默认 false
const groupInvalid = inject(PIN_INPUT_INVALID_KEY, computed(() => false))
// 合并单元格自身 prop、分组注入态与原生 aria-invalid，统一驱动错误态样式与无障碍标记
const isInvalid = computed(() => Boolean(props.invalid) || groupInvalid.value || attrs['aria-invalid'] === 'true' || attrs['aria-invalid'] === true)
</script>

<template>
  <PinInputInput
    data-slot="pin-input-slot"
    v-bind="forwardedProps"
    :aria-invalid="isInvalid || undefined"
    :data-invalid="isInvalid ? 'true' : undefined"
    :class="cn(
      'relative flex h-11 w-10 sm:w-11 items-center justify-center rounded-[10px] border border-border bg-card dark:bg-input/30 font-mono text-base font-semibold tabular-nums shadow-xs transition-[border-color,background-color,box-shadow,color] duration-150 outline-none text-center focus:z-10 focus:border-primary focus:ring-2 focus:ring-primary/20',
      isInvalid && 'border-destructive bg-destructive/[0.08] text-destructive dark:bg-destructive/15 focus:border-destructive focus:ring-destructive/25',
      props.class
    )"
  />
</template>
