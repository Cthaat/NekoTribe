<!--
  嵌套对象类型自动表单字段组件（AutoFormFieldObject）：以单面板可折叠 Accordion 包裹并递归渲染 ZodObject 的全部子字段。
  核心机制：
  1. 解包对象 schema.shape，按字段推导子项类型、默认值、枚举选项与必填标志；
  2. 以 `${fieldName}.${key}` 拼接点路径传给子级 AutoFormField，保证嵌套表单值结构与 vee-validate 对齐；
  3. 注入对象级 FieldContextKey，使内部 FormItem 拥有有效的字段上下文。
-->
<script setup lang="ts" generic="T extends ZodRawShape">
import type { ZodAny, ZodObject, ZodRawShape } from 'zod/v3'
import type { Config, ConfigItem, Shape } from './interface'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion'
import { FormItem } from '@/components/ui/form'
import { FieldContextKey, useField } from 'vee-validate'
import { computed, provide } from 'vue'
import AutoFormField from './AutoFormField.vue'
import AutoFormLabel from './AutoFormLabel.vue'
import { beautifyObjectName, getBaseSchema, getBaseType, getDefaultValueInZodStack } from './utils'

// 嵌套对象字段入参：schema 为对应层级的 ZodObject 定义
const props = defineProps<{
  fieldName: string
  required?: boolean
  config?: Config<T>
  schema?: ZodObject<T>
  disabled?: boolean
}>()

// 递归提取当前 ZodObject 内每个子属性的渲染元数据（类型、默认值、枚举项、必填态）
const shapes = computed(() => {
  const val: Record<string, Shape> = {}

  if (!props.schema)
    return
  // 解包可能存在的 optional/default 包装层，读取最底层对象的 shape 字典
  const shape = getBaseSchema(props.schema)?.shape
  if (!shape)
    return
  Object.keys(shape).forEach((name) => {
    const item = shape[name] as ZodAny
    const baseItem = getBaseSchema(item) as ZodAny
    let options = (baseItem && 'values' in baseItem._def) ? baseItem._def.values as string[] : undefined
    // 将 ZodNativeEnum 枚举对象的值数组化，统一交由枚举字段组件渲染
    if (!Array.isArray(options) && typeof options === 'object')
      options = Object.values(options)

    val[name] = {
      type: getBaseType(item),
      default: getDefaultValueInZodStack(item),
      options,
      required: !['ZodOptional', 'ZodNullable'].includes(item._def.typeName),
      // 保留原始 item 以便继续向下传递描述信息与嵌套定义
      schema: item,
    }
  })
  return val
})

// 注册并注入对象级字段上下文，确保折叠容器内部的 FormItem 关联到当前对象路径
const fieldContext = useField(props.fieldName)
// @ts-expect-error ignore missing `id`
provide(FieldContextKey, fieldContext)
</script>

<template>
  <section>
    <slot v-bind="props">
      <Accordion type="single" as-child class="w-full" collapsible :disabled="disabled">
        <FormItem>
          <AccordionItem :value="fieldName" class="border-none">
            <AccordionTrigger>
              <AutoFormLabel class="text-base" :required="required">
                {{ schema?.description || beautifyObjectName(fieldName) }}
              </AutoFormLabel>
            </AccordionTrigger>
            <AccordionContent class="p-1 space-y-5">
              <template v-for="(shape, key) in shapes" :key="key">
                <AutoFormField
                  :config="config?.[key as keyof typeof config] as ConfigItem"
                  :field-name="`${fieldName}.${key.toString()}`"
                  :label="key.toString()"
                  :shape="shape"
                />
              </template>
            </AccordionContent>
          </AccordionItem>
        </FormItem>
      </Accordion>
    </slot>
  </section>
</template>
