<!--
  表单字段标签组件（基于本地 Label 原语与 useFormField 封装）
  自动将 html for 属性指向关联 FormControl 的 formItemId，并随字段校验错误态同步 data-error 属性
  以高亮错误色（text-destructive-foreground）。
-->
<script lang="ts" setup>
import type { LabelProps } from 'reka-ui'
import type { HTMLAttributes } from 'vue'
import { cn } from '@/lib/utils'
import { Label } from '@/components/ui/label'
import { useFormField } from './useFormField'

const props = defineProps<LabelProps & { class?: HTMLAttributes['class'] }>()

// 获取当前字段错误态与控件 ID，分别用于驱动错误样式与 label[for] 焦点关联
const { error, formItemId } = useFormField()
</script>

<template>
  <Label
    data-slot="form-label"
    :data-error="!!error"
    :class="cn(
      'data-[error=true]:text-destructive-foreground',
      props.class,
    )"
    :for="formItemId"
  >
    <slot />
  </Label>
</template>
