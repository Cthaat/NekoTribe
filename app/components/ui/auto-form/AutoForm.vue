<!--
  声明式自动表单根组件（AutoForm）：依据 Zod v3 schema 自动解析字段元信息（Shape）并渲染对应表单控件。
  核心流程：
  1. 通过 provideDependencies 向所有后代字段注入跨字段联动规则；
  2. 解包顶层 ZodObject/ZodEffects，逐字段推导类型、默认值、枚举选项与必填状态；
  3. 支持「外部受控 form（原生 <form> + handleSubmit）」与「内置 Form（自动挂载 toTypedSchema 与 keepValues）」双模式。
  扩展点：提供 #customAutoForm 整体接管布局插槽、按字段名命名的具名插槽以及默认底部插槽（常用于提交按钮）。
-->
<script setup lang="ts" generic="T extends ZodObjectOrWrapped">
import type { FormContext, GenericObject } from 'vee-validate'
import type { z, ZodAny } from 'zod/v3'
import type { Config, ConfigItem, Dependency, Shape } from './interface'
import { Form } from '@/components/ui/form'
import { toTypedSchema } from '@vee-validate/zod'
import { computed, toRefs } from 'vue'
import AutoFormField from './AutoFormField.vue'
import { provideDependencies } from './dependencies'
import { getBaseSchema, getBaseType, getDefaultValueInZodStack, getObjectFormSchema, type ZodObjectOrWrapped } from './utils'

// 表单驱动入参：schema 为必填 Zod 校验定义；form 存在时切换为外部 vee-validate 上下文接管模式
const props = defineProps<{
  schema: T
  form?: FormContext<GenericObject>
  fieldConfig?: Config<z.infer<T>>
  dependencies?: Dependency<z.infer<T>>[]
}>()

// 校验通过后向外抛出按 schema 推断的强类型表单值
const emits = defineEmits<{
  submit: [event: z.infer<T>]
}>()

// 将响应式依赖规则通过 Reka UI context 下发给各层 AutoFormField 消费
const { dependencies } = toRefs(props)
provideDependencies(dependencies)

// 遍历解包后的 ZodObject shape，提取每个顶层字段的渲染元数据
const shapes = computed(() => {
  const val: Record<string, Shape> = {}
  const baseSchema = getObjectFormSchema(props.schema)
  const shape = baseSchema.shape
  Object.keys(shape).forEach((name) => {
    const item = shape[name] as ZodAny
    // 解包 optional/nullable/default/effects 以获取最底层 Zod 定义
    const baseItem = getBaseSchema(item) as ZodAny
    let options = (baseItem && 'values' in baseItem._def) ? baseItem._def.values as string[] : undefined
    // 兼容 ZodNativeEnum：将枚举对象的值转换为字符串数组供下拉/单选消费
    if (!Array.isArray(options) && typeof options === 'object')
      options = Object.values(options)

    val[name] = {
      type: getBaseType(item),
      default: getDefaultValueInZodStack(item),
      options,
      // 仅当外层未被 ZodOptional / ZodNullable 包裹时视为默认必填
      required: !['ZodOptional', 'ZodNullable'].includes(item._def.typeName),
      schema: baseItem,
    }
  })
  return val
})

// 组合 shape、字段名与外部 fieldConfig，专供 #customAutoForm 自定义布局插槽使用
const fields = computed(() => {
  const val: Record<string, { shape: Shape, fieldName: string, config: ConfigItem }> = {}
  for (const [key, shape] of Object.entries(shapes.value)) {
    val[key] = {
      shape,
      config: props.fieldConfig?.[key] as ConfigItem,
      fieldName: key,
    }
  }
  return val
})

// 外部传入 form 上下文时直接渲染原生 <form>，否则回退到内置 vee-validate Form 容器
const formComponent = computed(() => props.form ? 'form' : Form)
const formComponentProps = computed(() => {
  if (props.form) {
    // 受控模式：使用外部 FormContext 的 handleSubmit 触发校验并透传 submit 事件
    return {
      onSubmit: props.form.handleSubmit(val => emits('submit', val)),
    }
  }
  else {
    // 自治模式：由 Zod schema 转换为 vee-validate TypedSchema，keepValues 防止条件隐藏字段时丢失值
    const formSchema = toTypedSchema(props.schema)
    return {
      keepValues: true,
      validationSchema: formSchema,
      onSubmit: (val: GenericObject) => emits('submit', val),
    }
  }
})
</script>

<template>
  <component
    :is="formComponent"
    v-bind="formComponentProps"
  >
    <slot name="customAutoForm" :fields="fields">
      <template v-for="(shape, key) of shapes" :key="key">
        <slot
          :shape="shape"
          :name="key.toString() as keyof z.infer<T>"
          :field-name="key.toString()"
          :config="fieldConfig?.[key as keyof typeof fieldConfig] as ConfigItem"
        >
          <AutoFormField
            :config="fieldConfig?.[key as keyof typeof fieldConfig] as ConfigItem"
            :field-name="key.toString()"
            :shape="shape"
          />
        </slot>
      </template>
    </slot>

    <slot :shapes="shapes" />
  </component>
</template>
