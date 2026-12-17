<!--
  分页项水平列表容器（PaginationContent），基于 Reka UI `PaginationList` 封装。
  以横向弹性布局排列页码项、省略号与翻页按钮，并通过作用域插槽透传 Reka UI 生成的 `items` 分页序列。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { PaginationList, type PaginationListProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收 Reka UI 分页列表属性与外部样式类
const props = defineProps<PaginationListProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class，仅透传原生列表属性给 PaginationList
const delegatedProps = reactiveOmit(props, 'class')
</script>

<template>
  <PaginationList
    v-slot="slotProps"
    data-slot="pagination-content"
    v-bind="delegatedProps"
    :class="cn('flex flex-row items-center gap-1', props.class)"
  >
    <slot v-bind="slotProps" />
  </PaginationList>
</template>
