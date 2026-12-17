<!--
  数值类型自动表单字段组件（AutoFormFieldNumber）：渲染 type="number" 的受控 Input，并禁用非声明属性自动透传。
  注意：通过 defineOptions({ inheritAttrs: false }) 避免非 props 属性意外落到外层 FormField 上导致警告或错位。
-->
<script setup lang="ts">
import type { FieldProps } from './interface'
import { FormControl, FormDescription, FormField, FormItem, FormMessage } from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import AutoFormLabel from './AutoFormLabel.vue'
import { beautifyObjectName } from './utils'

// 显式关闭属性继承，防止外部透传 attrs 污染 vee-validate FormField 根节点
defineOptions({
  inheritAttrs: false,
})

// 接收通用字段属性定义
defineProps<FieldProps>()
</script>

<template>
  <FormField v-slot="slotProps" :name="fieldName">
    <FormItem>
      <AutoFormLabel v-if="!config?.hideLabel" :required="required">
        {{ config?.label || beautifyObjectName(label ?? fieldName) }}
      </AutoFormLabel>
      <FormControl>
        <slot v-bind="slotProps">
          <Input type="number" v-bind="{ ...slotProps.componentField, ...config?.inputProps }" :disabled="config?.inputProps?.disabled ?? disabled" />
        </slot>
      </FormControl>
      <FormDescription v-if="config?.description">
        {{ config.description }}
      </FormDescription>
      <FormMessage />
    </FormItem>
  </FormField>
</template>
