<!--
  表单字段校验错误消息组件（基于 vee-validate ErrorMessage 与 useFormField 封装）
  按当前字段 name 自动渲染 vee-validate 校验失败文案，并绑定 formMessageId 供 FormControl 的
  aria-describedby 关联读屏提示。
-->
<script lang="ts" setup>
import { ErrorMessage } from 'vee-validate'
import { type HTMLAttributes, toValue } from 'vue'
import { cn } from '@/lib/utils'
import { useFormField } from './useFormField'

const props = defineProps<{
  class?: HTMLAttributes['class']
}>()

// 从字段上下文读取字段名（可能为 Ref/Getter，模板中通过 toValue 解包）与错误节点 ID
const { name, formMessageId } = useFormField()
</script>

<template>
  <ErrorMessage
    :id="formMessageId"
    data-slot="form-message"
    as="p"
    :name="toValue(name)"
    :class="cn('text-destructive-foreground text-sm', props.class)"
  />
</template>
