<!--
  Switch 拨动开关组件，基于 Reka-UI 的 SwitchRoot 与 SwitchThumb 封装。
  通过双向计算属性同时兼容 v-model（Reka-UI 标准）与 v-model:checked（历史 Radix-Vue 约定），
  视觉上采用 48×28px 胶囊轨道搭配 24px 悬浮圆钮及弹簧缓动曲线（--ease-spring），并开放 #thumb 具名插槽。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { computed } from 'vue'
import {
  SwitchRoot,
  type SwitchRootEmits,
  type SwitchRootProps,
  SwitchThumb,
} from 'reka-ui'
import { cn } from '@/lib/utils'

/** 扩展 SwitchRootProps，补充 checked 属性以兼容旧版双向绑定调用 */
type SwitchProps = SwitchRootProps & {
  checked?: boolean | null
  class?: HTMLAttributes['class']
}

/** 扩展 SwitchRootEmits，同步派发 update:checked 事件 */
type SwitchEmits = SwitchRootEmits & {
  'update:checked': [payload: boolean]
}

const props = defineProps<SwitchProps>()

const emits = defineEmits<SwitchEmits>()

// 剔除由计算属性接管的 checked / modelValue 及样式 class，避免与底层 v-model 冲突
const delegatedProps = reactiveOmit(
  props,
  'checked',
  'class',
  'modelValue'
)

// 桥接两套受控协议：读取优先取 checked，写入同时广播 update:modelValue 与 update:checked
const modelValue = computed({
  get: () => props.checked ?? props.modelValue,
  set: (value: boolean) => {
    emits('update:modelValue', value)
    emits('update:checked', value)
  },
})

</script>

<template>
  <SwitchRoot
    data-slot="switch"
    v-bind="delegatedProps"
    v-model="modelValue"
    :class="cn(
      'peer data-[state=checked]:bg-primary data-[state=unchecked]:bg-input focus-visible:border-ring focus-visible:ring-ring/50 dark:data-[state=unchecked]:bg-input inline-flex h-[28px] w-[48px] shrink-0 items-center rounded-full border-0 p-[2px] transition-colors outline-none focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50',
      props.class,
    )"
  >
    <!-- 弹簧曲线驱动的滑动圆钮，支持在 #thumb 插槽内嵌入状态图标 -->
    <SwitchThumb
      data-slot="switch-thumb"
      :class="cn('pointer-events-none block size-[24px] rounded-full bg-white shadow-[0_2px_6px_rgba(15,23,42,0.18)] ring-0 transition-transform duration-200 ease-[var(--ease-spring)] data-[state=checked]:translate-x-[20px] data-[state=unchecked]:translate-x-0')"
    >
      <slot name="thumb" />
    </SwitchThumb>
  </SwitchRoot>
</template>
