<!--
  面包屑折叠省略指示器（BreadcrumbEllipsis）：用于深层级路径被折叠时占位，默认渲染 MoreHorizontal 图标并支持默认插槽替换。
  无障碍设计：外层标注 role="presentation" 与 aria-hidden="true"，同时内置 sr-only 国际化「更多」文本。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { MoreHorizontal } from 'lucide-vue-next'
import { cn } from '@/lib/utils'

// 接收外部样式覆盖类，并读取国际化函数渲染屏幕阅读器专用文案
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()

const { t } = useAppLocale()
</script>

<template>
  <span
    data-slot="breadcrumb-ellipsis"
    role="presentation"
    aria-hidden="true"
    :class="cn('flex size-9 items-center justify-center', props.class)"
  >
    <slot>
      <MoreHorizontal class="size-4" />
    </slot>
    <span class="sr-only">{{ t('common.more') }}</span>
  </span>
</template>
