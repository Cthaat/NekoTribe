<!--
  表单字段说明文本组件（FormDescription）
  从 useFormField 读取当前字段的 formDescriptionId 并绑定到 <p> 元素，
  使 FormControl 的 aria-describedby 能准确指向该帮助文案。
-->
<script lang="ts" setup>
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'
import { useFormField } from './useFormField'

const props = defineProps<{
  class?: HTMLAttributes['class']
}>()

// 读取与当前 FormItem 绑定的描述节点唯一 ID，用于与 FormControl 建立 aria-describedby 关联
const { formDescriptionId } = useFormField()
</script>

<template>
  <p
    :id="formDescriptionId"
    data-slot="form-description"
    :class="cn('text-muted-foreground text-sm', props.class)"
  >
    <slot />
  </p>
</template>
