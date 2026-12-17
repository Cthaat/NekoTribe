<!--
  下拉选择器根容器（Select），基于 Reka UI `SelectRoot` 封装。
  管理当前选中值、展开状态、禁用态及表单 name/required 校验上下文，
  通过 `useForwardPropsEmits` 完整转发 `v-model` 与 `v-model:open` 双向绑定事件。
-->
<script setup lang="ts">
import type { SelectRootEmits, SelectRootProps } from 'reka-ui'
import { SelectRoot, useForwardPropsEmits } from 'reka-ui'

// 透传 SelectRoot 全部状态属性（modelValue、open、disabled、multiple 等）与变更事件
const props = defineProps<SelectRootProps>()
const emits = defineEmits<SelectRootEmits>()

const forwarded = useForwardPropsEmits(props, emits)
</script>

<template>
  <SelectRoot
    data-slot="select"
    v-bind="forwarded"
  >
    <slot />
  </SelectRoot>
</template>
