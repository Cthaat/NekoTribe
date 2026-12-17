<!--
  下拉选项分组容器（SelectGroup），轻量封装 Reka UI `SelectGroup`。
  用于配合 `SelectLabel` 将下拉列表中的相关选项按语义归组并建立 ARIA 分组关联。
-->
<script setup lang="ts">
import { SelectGroup, type SelectGroupProps } from 'reka-ui'

// 直接透传 SelectGroup 原生属性
const props = defineProps<SelectGroupProps>()
</script>

<template>
  <SelectGroup
    data-slot="select-group"
    v-bind="props"
  >
    <slot />
  </SelectGroup>
</template>
