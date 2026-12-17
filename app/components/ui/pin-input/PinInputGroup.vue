<!--
  验证码槽位分组容器（PinInputGroup），基于 Reka UI `Primitive` 封装。
  核心增强能力：
  1. 通过 `PIN_INPUT_INVALID_KEY` 向所有子 `PinInputSlot` 广播整组校验错误状态（invalid）；
  2. 监听递增的 `shakeKey` 触发 340ms 水平抖动反馈（`otp-shake-active`），适配 OTP 校验失败时的触觉动效。
-->
<script setup lang="ts">
import { computed, onUnmounted, provide, ref, watch, type HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { Primitive, type PrimitiveProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'
import { PIN_INPUT_INVALID_KEY } from './index'

// 扩展样式类、整组错误态标志 invalid 与触发错误抖动的单调计数器 shakeKey
const props = defineProps<PrimitiveProps & {
  class?: HTMLAttributes['class']
  invalid?: boolean
  shakeKey?: number
}>()
// 剥离本地状态控制字段，仅透传 Primitive 原生属性（如 as、asChild）
const delegatedProps = reactiveOmit(props, 'class', 'invalid', 'shakeKey')
const forwardedProps = useForwardProps(delegatedProps)

// 向后代 PinInputSlot 注入响应式错误态，统一联动每个格子的危险边框与 aria-invalid
provide(PIN_INPUT_INVALID_KEY, computed(() => Boolean(props.invalid)))

// 抖动动画激活状态与复位定时器句柄
const shaking = ref(false)
let shakeTimer: ReturnType<typeof setTimeout> | null = null

// 清理尚未触发的抖动复位定时器，避免多次连续报错时定时竞态或卸载后泄漏
function clearShakeTimer() {
  if (shakeTimer !== null) {
    clearTimeout(shakeTimer)
    shakeTimer = null
  }
}

// 每次 shakeKey 变化且为有效值时，先关闭再在下一帧重新开启抖动类，强制重播 CSS 关键帧动画
watch(() => props.shakeKey, (next, prev) => {
  if (!next || next === prev) return
  clearShakeTimer()
  shaking.value = false
  if (typeof requestAnimationFrame === 'function') {
    // 浏览器环境借由 rAF 隔帧重挂动画类，确保连续校验失败也能再次触发抖动
    requestAnimationFrame(() => {
      shaking.value = true
      shakeTimer = setTimeout(() => {
        shaking.value = false
        shakeTimer = null
      }, 340)
    })
  } else {
    // 非浏览器/测试环境无 rAF 时的降级分支
    shaking.value = true
    shakeTimer = setTimeout(() => {
      shaking.value = false
      shakeTimer = null
    }, 340)
  }
})

// 组件卸载时释放残留定时器
onUnmounted(clearShakeTimer)
</script>

<template>
  <Primitive
    data-slot="pin-input-group"
    :data-invalid="props.invalid ? 'true' : undefined"
    v-bind="forwardedProps"
    :class="cn('flex items-center gap-2', shaking && 'otp-shake-active', props.class)"
  >
    <slot />
  </Primitive>
</template>
