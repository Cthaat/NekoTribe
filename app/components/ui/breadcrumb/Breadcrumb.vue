<!--
  面包屑导航根容器（Breadcrumb）：输出语义化 <nav> 地标元素并通过 useAppLocale 注入国际化 aria-label。
  组合结构：内部包裹 BreadcrumbList 及若干 BreadcrumbItem / BreadcrumbSeparator / BreadcrumbPage。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'

// 接收外部自定义样式类，并获取多语言翻译函数供 <nav> 的 aria-label 使用
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()

const { t } = useAppLocale()
</script>

<template>
  <nav
    :aria-label="t('common.breadcrumb')"
    data-slot="breadcrumb"
    :class="props.class"
  >
    <slot />
  </nav>
</template>
