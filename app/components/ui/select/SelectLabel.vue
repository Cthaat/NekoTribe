<!--
  下拉选项分组标题（SelectLabel），基于 Reka UI `SelectLabel` 封装。
  用于置于 `SelectGroup` 顶部展示不可选中的分组名称，采用标准内边距与中等字重样式并与外部 `props.class` 合并。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { SelectLabel, type SelectLabelProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收分组标题属性与可选外部样式类（模板侧仅合并 class，保留默认插槽作为标题文案）
const props = defineProps<SelectLabelProps & { class?: HTMLAttributes['class'] }>()
</script>

<template>
  <SelectLabel
    data-slot="select-label"
    :class="cn('px-2 py-1.5 text-sm font-medium', props.class)"
  >
    <slot />
  </SelectLabel>
</template>
