<script setup lang="ts">
import { computed, onUnmounted, provide, ref, watch, type HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { Primitive, type PrimitiveProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'
import { PIN_INPUT_INVALID_KEY } from './index'

const props = defineProps<PrimitiveProps & {
  class?: HTMLAttributes['class']
  invalid?: boolean
  shakeKey?: number
}>()
const delegatedProps = reactiveOmit(props, 'class', 'invalid', 'shakeKey')
const forwardedProps = useForwardProps(delegatedProps)

provide(PIN_INPUT_INVALID_KEY, computed(() => Boolean(props.invalid)))

const shaking = ref(false)
let shakeTimer: ReturnType<typeof setTimeout> | null = null

function clearShakeTimer() {
  if (shakeTimer !== null) {
    clearTimeout(shakeTimer)
    shakeTimer = null
  }
}

watch(() => props.shakeKey, (next, prev) => {
  if (!next || next === prev) return
  clearShakeTimer()
  shaking.value = false
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      shaking.value = true
      shakeTimer = setTimeout(() => {
        shaking.value = false
        shakeTimer = null
      }, 340)
    })
  } else {
    shaking.value = true
    shakeTimer = setTimeout(() => {
      shaking.value = false
      shakeTimer = null
    }, 340)
  }
})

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
