<!--
  面包屑当前页面节点（BreadcrumbPage）：标识路径末端的当前所在页面，不可点击且以前景色突出显示。
  无障碍契约：遵循 WAI-ARIA Breadcrumb 模式，声明 role="link"、aria-disabled="true" 与 aria-current="page"。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'

// 接收外部覆盖样式类，默认以前景色（text-foreground）区分于可跳转祖先层级
const props = defineProps<{
  class?: HTMLAttributes['class']
}>()
</script>

<template>
  <span
    data-slot="breadcrumb-page"
    role="link"
    aria-disabled="true"
    aria-current="page"
    :class="cn('text-foreground font-normal', props.class)"
  >
    <slot />
  </span>
</template>
