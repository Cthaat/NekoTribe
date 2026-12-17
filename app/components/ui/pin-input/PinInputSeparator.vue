<!--
  验证码分段分隔符（PinInputSeparator），基于 Reka UI `Primitive` 封装。
  用于将长验证码拆分为易读区段（如 3-3 结构），默认插槽内置短横线 `Minus` 图标并支持自定义分隔元素。
-->
<script setup lang="ts">
import { Minus } from 'lucide-vue-next'
import { Primitive, type PrimitiveProps, useForwardProps } from 'reka-ui'

// 透传 Primitive 原生属性（如 as、asChild）
const props = defineProps<PrimitiveProps>()
const forwardedProps = useForwardProps(props)
</script>

<template>
  <Primitive
    data-slot="pin-input-separator"
    v-bind="forwardedProps"
  >
    <slot>
      <Minus />
    </slot>
  </Primitive>
</template>
