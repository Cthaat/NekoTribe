<!--
  表单项作用域容器组件（FormItem）
  利用 Reka-UI useId 生成跨 SSR/CSR 稳定的唯一 ID，并通过 FORM_ITEM_INJECTION_KEY 向下游
  FormLabel / FormControl / FormDescription / FormMessage 注入共享前缀，同时提供纵向网格间距。
-->
<script lang="ts" setup>
import { useId } from 'reka-ui'
import { type HTMLAttributes, provide } from 'vue'
import { cn } from '@/lib/utils'
import { FORM_ITEM_INJECTION_KEY } from './injectionKeys'

const props = defineProps<{
  class?: HTMLAttributes['class']
}>()

// 生成当前表单项专属的唯一基础 ID，并注入给同一作用域内的标签、控件、说明与错误消息组件
const id = useId()
provide(FORM_ITEM_INJECTION_KEY, id)
</script>

<template>
  <div
    data-slot="form-item"
    :class="cn('grid gap-2', props.class)"
  >
    <slot />
  </div>
</template>
