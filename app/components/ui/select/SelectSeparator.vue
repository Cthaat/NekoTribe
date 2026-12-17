<!--
  Select 下拉菜单分组分隔线组件，封装 Reka-UI 的 SelectSeparator。
  在下拉列表选项组之间绘制 1px 横向分隔线，并通过 pointer-events-none 防止干扰选项悬停与键盘导航。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { SelectSeparator, type SelectSeparatorProps } from 'reka-ui'
import { cn } from '@/lib/utils'

const props = defineProps<SelectSeparatorProps & { class?: HTMLAttributes['class'] }>()

// 剔除外部 class 以便统一经由 cn 合并主题边框样式
const delegatedProps = reactiveOmit(props, 'class')
</script>

<template>
  <SelectSeparator
    data-slot="select-separator"
    v-bind="delegatedProps"
    :class="cn('bg-border pointer-events-none -mx-1 my-1 h-px', props.class)"
  />
</template>
