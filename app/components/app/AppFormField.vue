<!--
  表单字段快捷包装组件（AppFormField）：整合 `ui/form` 的 `FormField`/`FormItem`/`FormLabel`/`FormControl`/`FormDescription`/`FormMessage`，
  将 `FormField` 的作用域绑定对象透传至默认插槽，统一表单标签、辅助说明与校验错误提示的排版结构。
-->
<script setup lang="ts">
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage
} from '@/components/ui/form';

/** 表单字段绑定名（与校验 Schema 键一致）及可选标签/辅助描述 */
interface Props {
  name: string;
  label?: string;
  description?: string;
}

const props = defineProps<Props>();
</script>

<template>
  <FormField v-slot="slotProps" :name="props.name">
    <FormItem>
      <FormLabel v-if="props.label">
        {{ props.label }}
      </FormLabel>
      <FormControl>
        <slot v-bind="slotProps" />
      </FormControl>
      <FormDescription v-if="props.description">
        {{ props.description }}
      </FormDescription>
      <FormMessage />
    </FormItem>
  </FormField>
</template>
