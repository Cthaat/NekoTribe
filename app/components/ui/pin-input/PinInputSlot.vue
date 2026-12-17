<script setup lang="ts">
import { computed, inject, useAttrs, type HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { PinInputInput, type PinInputInputProps, useForwardProps } from 'reka-ui'
import { cn } from '@/lib/utils'
import { PIN_INPUT_INVALID_KEY } from './index'

const props = defineProps<PinInputInputProps & {
  class?: HTMLAttributes['class']
  invalid?: boolean
}>()

const attrs = useAttrs()
const delegatedProps = reactiveOmit(props, 'class', 'invalid')
const forwardedProps = useForwardProps(delegatedProps)
const groupInvalid = inject(PIN_INPUT_INVALID_KEY, computed(() => false))
const isInvalid = computed(() => Boolean(props.invalid) || groupInvalid.value || attrs['aria-invalid'] === 'true' || attrs['aria-invalid'] === true)
</script>

<template>
  <PinInputInput
    data-slot="pin-input-slot"
    v-bind="forwardedProps"
    :aria-invalid="isInvalid || undefined"
    :data-invalid="isInvalid ? 'true' : undefined"
    :class="cn(
      'relative flex h-10 w-10 items-center justify-center rounded-[10px] border border-input bg-background dark:bg-input/30 font-mono text-base font-semibold tabular-nums shadow-xs transition-[border-color,background-color,box-shadow,color] duration-150 outline-none text-center focus:z-10 focus:border-ring focus:ring-[3px] focus:ring-ring/50',
      isInvalid && 'border-destructive bg-destructive/10 text-destructive dark:bg-destructive/15 focus:border-destructive focus:ring-destructive/25',
      props.class
    )"
  />
</template>
