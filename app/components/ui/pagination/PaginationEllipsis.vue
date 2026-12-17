<!--
  分页折叠省略符（PaginationEllipsis），基于 Reka UI `PaginationEllipsis` 封装。
  在页码区间被截断时显示三点图标，并结合 `useAppLocale()` 提供国际化读屏文案（`sr-only`），
  默认插槽允许调用方自定义省略展示内容。
-->
<script setup lang="ts">
import type { HTMLAttributes } from 'vue'
import { reactiveOmit } from '@vueuse/core'
import { MoreHorizontal } from 'lucide-vue-next'
import { PaginationEllipsis, type PaginationEllipsisProps } from 'reka-ui'
import { cn } from '@/lib/utils'

// 接收 Reka UI 省略符属性与自定义样式类
const props = defineProps<PaginationEllipsisProps & { class?: HTMLAttributes['class'] }>()

// 剥离 class 避免重复绑定；加载应用多语言函数用于无障碍辅助文本
const delegatedProps = reactiveOmit(props, 'class')
const { t } = useAppLocale()
</script>

<template>
  <PaginationEllipsis
    data-slot="pagination-ellipsis"
    v-bind="delegatedProps"
    :class="cn('flex size-9 items-center justify-center', props.class)"
  >
    <slot>
      <MoreHorizontal class="size-4" />
      <span class="sr-only">{{ t('common.morePages') }}</span>
    </slot>
  </PaginationEllipsis>
</template>
