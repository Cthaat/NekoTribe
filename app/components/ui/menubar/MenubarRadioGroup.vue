<!--
  菜单栏单选分组容器（MenubarRadioGroup），基于 Reka UI `MenubarRadioGroup` 封装。
  负责协调内部多个 `MenubarRadioItem` 的互斥选中状态，并通过 `useForwardPropsEmits` 双向同步 `modelValue`。
-->
<script setup lang="ts">
import {
  MenubarRadioGroup,
  type MenubarRadioGroupEmits,
  type MenubarRadioGroupProps,
  useForwardPropsEmits,
} from 'reka-ui'

// 透传单选组受控值及变更事件（如 update:modelValue）
const props = defineProps<MenubarRadioGroupProps>()
const emits = defineEmits<MenubarRadioGroupEmits>()

const forwarded = useForwardPropsEmits(props, emits)
</script>

<template>
  <MenubarRadioGroup
    data-slot="menubar-radio-group"
    v-bind="forwarded"
  >
    <slot />
  </MenubarRadioGroup>
</template>
