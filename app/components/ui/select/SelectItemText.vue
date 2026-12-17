<!--
  下拉选项文本包装器（SelectItemText），轻量封装 Reka UI `SelectItemText`。
  显式标记选项中需要同步回显到 `SelectValue` 的核心文案区域（通常供自定义 `SelectItem` 结构时单独使用）。
-->
<script setup lang="ts">
import { SelectItemText, type SelectItemTextProps } from 'reka-ui'

// 直接透传 SelectItemText 原生属性
const props = defineProps<SelectItemTextProps>()
</script>

<template>
  <SelectItemText
    data-slot="select-item-text"
    v-bind="props"
  >
    <slot />
  </SelectItemText>
</template>
