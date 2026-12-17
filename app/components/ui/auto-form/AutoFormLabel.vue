<!--
  自动表单字段标签组件（AutoFormLabel）：封装通用 FormLabel，在字段为必填时自动追加警示色星号标记。
  上游：由所有 AutoFormField* 子组件复用，自动继承所在 FormItem 提供的无障碍 for/error 绑定。
-->
<script setup lang="ts">
import { FormLabel } from '@/components/ui/form'

// 控制是否在标签尾部显示必填星号（*）
defineProps<{
  required?: boolean
}>()
</script>

<template>
  <FormLabel>
    <slot />
    <span v-if="required" class="text-destructive"> *</span>
  </FormLabel>
</template>
