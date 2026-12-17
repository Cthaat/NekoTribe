<!--
  验证码/PIN 码输入根容器（PinInput），基于 Reka UI `PinInputRoot` 封装。
  管理分段输入框数组值（默认初始化为空数组 `[]`）、自动跳格、粘贴拆分与完成事件（complete），
  内部子组件处于禁用态时通过 `has-disabled:opacity-50` 统一弱化整体视觉。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { PinInputRoot, type PinInputRootEmits, type PinInputRootProps, useForwardPropsEmits } from 'reka-ui'
import { cn } from '@/lib/utils'

// 继承 Reka UI PinInputRoot 属性并确保 modelValue 默认为空数组，避免受控初始化异常
const props = withDefaults(defineProps<PinInputRootProps & { class?: HTMLAttributes['class'] }>(), {
  modelValue: () => [],
})
// 透传值更新（update:modelValue）与输入完成（complete）事件
const emits = defineEmits<PinInputRootEmits>()

// 剥离 class 后统一转发其余 props 与 emits
const delegatedProps = reactiveOmit(props, 'class')

const forwarded = useForwardPropsEmits(delegatedProps, emits)
</script>

<template>
  <PinInputRoot
    data-slot="pin-input"
    v-bind="forwarded" :class="cn('flex items-center gap-2 has-disabled:opacity-50 disabled:cursor-not-allowed', props.class)"
  >
    <slot />
  </PinInputRoot>
</template>
