<!--
  数组类型自动表单字段组件（AutoFormFieldArray）：基于 vee-validate FieldArray 与 Accordion 渲染可动态增删的折叠数组项。
  核心机制：
  1. 解包 ZodArray 或被 ZodDefault 包裹的数组 schema，推导单个元素类型 itemShape 递归交给 AutoFormField 渲染；
  2. 手动调用 useField 并向后代 provide FieldContextKey，使数组级 FormMessage 能正确显示数组整体校验错误；
  3. 每条数组项按 `${fieldName}[${index}]` 路径绑定，支持删除（含 i18n 无障碍标签）与尾部追加（push(null)）。
-->
<script setup lang="ts" generic="T extends z.ZodAny">
import type { Config, ConfigItem } from './interface'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion'
import { Button } from '@/components/ui/button'
import { FormItem, FormMessage } from '@/components/ui/form'
import { Separator } from '@/components/ui/separator'
import { PlusIcon, TrashIcon } from 'lucide-vue-next'
import { FieldArray, FieldContextKey, useField } from 'vee-validate'
import { computed, provide } from 'vue'
import * as z from 'zod/v3'
import AutoFormField from './AutoFormField.vue'
import AutoFormLabel from './AutoFormLabel.vue'
import { beautifyObjectName, getBaseType } from './utils'

// 引入全局国际化文案（用于删除按钮的 aria-label）
const { t } = useAppLocale()

// 数组字段入参：schema 应为 ZodArray（或带默认值的 ZodDefault<ZodArray>）
const props = defineProps<{
  fieldName: string
  required?: boolean
  config?: Config<T>
  schema?: z.ZodArray<T>
  disabled?: boolean
}>()

// 类型守卫：判断 schema 是否直接为 ZodArray 实例
function isZodArray(
  item: z.ZodArray<z.ZodAny> | z.ZodDefault<z.ZodAny>,
): item is z.ZodArray<z.ZodAny> {
  return item instanceof z.ZodArray
}

// 类型守卫：判断 schema 是否为带默认值的 ZodDefault 包装层
function isZodDefault(
  item: z.ZodArray<z.ZodAny> | z.ZodDefault<z.ZodAny>,
): item is z.ZodDefault<z.ZodAny> {
  return item instanceof z.ZodDefault
}

// 提取数组内部元素 schema 并构造子项渲染元数据，供每个数组元素递归传给 AutoFormField
const itemShape = computed(() => {
  if (!props.schema)
    return

  // 兼容直接 ZodArray 与 ZodDefault(ZodArray) 两种定义结构
  const schema: z.ZodAny = isZodArray(props.schema)
    ? props.schema._def.type
    : isZodDefault(props.schema)
    // @ts-expect-error missing schema
      ? props.schema._def.innerType._def.type
      : null

  return {
    type: getBaseType(schema),
    schema,
  }
})

// 注册数组级字段上下文并注入给内部 FormItem / FormMessage，以便展示数组层面的校验报错（如最小长度）
const fieldContext = useField(props.fieldName)
// @ts-expect-error ignore missing `id`
provide(FieldContextKey, fieldContext)
</script>

<template>
  <FieldArray v-slot="{ fields, remove, push }" as="section" :name="fieldName">
    <slot v-bind="props">
      <Accordion type="multiple" class="w-full" collapsible :disabled="disabled" as-child>
        <FormItem>
          <AccordionItem :value="fieldName" class="border-none">
            <AccordionTrigger>
              <AutoFormLabel class="text-base" :required="required">
                {{ schema?.description || beautifyObjectName(fieldName) }}
              </AutoFormLabel>
            </AccordionTrigger>

            <AccordionContent>
              <template v-for="(field, index) of fields" :key="field.key">
                <div class="mb-4 p-1">
                  <AutoFormField
                    :field-name="`${fieldName}[${index}]`"
                    :label="fieldName"
                    :shape="itemShape!"
                    :config="config as ConfigItem"
                  />

                  <div class="!my-4 flex justify-end">
                    <Button
                      type="button"
                      size="icon"
                      variant="secondary"
                      :aria-label="t('common.delete')"
                      @click="remove(index)"
                    >
                      <TrashIcon :size="16" />
                    </Button>
                  </div>
                  <Separator v-if="!field.isLast" />
                </div>
              </template>

              <Button
                type="button"
                variant="secondary"
                class="mt-4 flex items-center"
                @click="push(null)"
              >
                <PlusIcon class="mr-2" :size="16" />
                Add
              </Button>
            </AccordionContent>

            <FormMessage />
          </AccordionItem>
        </FormItem>
      </Accordion>
    </slot>
  </FieldArray>
</template>
