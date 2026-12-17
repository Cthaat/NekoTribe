<!--
  下拉菜单单选组容器组件（基于 Reka-UI DropdownMenuRadioGroup 封装）
  管理一组互斥 DropdownMenuRadioItem 的选中值，完整转发 modelValue 及 update:modelValue 等事件。
-->
<script setup lang="ts">
import {
  DropdownMenuRadioGroup,
  type DropdownMenuRadioGroupEmits,
  type DropdownMenuRadioGroupProps,
  useForwardPropsEmits,
} from 'reka-ui'

const props = defineProps<DropdownMenuRadioGroupProps>()
const emits = defineEmits<DropdownMenuRadioGroupEmits>()

// 响应式转发单选组属性与选中值变更事件
const forwarded = useForwardPropsEmits(props, emits)
</script>

<template>
  <DropdownMenuRadioGroup
    data-slot="dropdown-menu-radio-group"
    v-bind="forwarded"
  >
    <slot />
  </DropdownMenuRadioGroup>
</template>
