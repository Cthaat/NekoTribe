<!--
  表单控件无障碍绑定桥接组件（基于 Reka-UI Slot + useFormField 封装）
  通过 Slot 以无额外包装 DOM 节点的方式，向直接子表单输入控件注入统一的 id、aria-invalid，
  并在存在校验错误时将 aria-describedby 同时关联描述节点与错误提示节点 ID。
-->
<script lang="ts" setup>
import { Slot } from 'reka-ui'
import { useFormField } from './useFormField'

// 从当前 FormField + FormItem 上下文读取校验错误状态与三组关联无障碍 ID
const { error, formItemId, formDescriptionId, formMessageId } = useFormField()
</script>

<template>
  <Slot
    :id="formItemId"
    data-slot="form-control"
    :aria-describedby="!error ? `${formDescriptionId}` : `${formDescriptionId} ${formMessageId}`"
    :aria-invalid="!!error"
  >
    <slot />
  </Slot>
</template>
