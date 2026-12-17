<!--
  分页导航根容器（Pagination），基于 Reka UI `PaginationRoot` 封装。
  负责维护总条目数、每页条数与当前页码状态（支持 `v-model:page`），并通过作用域插槽将
  Reka UI 计算出的页码上下文（`slotProps`）向下透传给内部分页列表与按钮。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { PaginationRoot, type PaginationRootEmits, type PaginationRootProps, useForwardPropsEmits } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收 Reka UI 分页根参数（total、itemsPerPage、page 等）与外部样式类
const props = defineProps<PaginationRootProps & {
  class?: HTMLAttributes['class']
}>()
// 转发页码变更等底层事件（如 update:page）
const emits = defineEmits<PaginationRootEmits>()

// 剥离 class 后统一转发其余 props 与 emits，保证受控分页双向绑定生效
const delegatedProps = reactiveOmit(props, 'class')
const forwarded = useForwardPropsEmits(delegatedProps, emits)
</script>

<template>
  <PaginationRoot
    v-slot="slotProps"
    data-slot="pagination"
    v-bind="forwarded"
    :class="cn('mx-auto flex w-full justify-center', props.class)"
  >
    <slot v-bind="slotProps" />
  </PaginationRoot>
</template>
