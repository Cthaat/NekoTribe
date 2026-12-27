<script setup lang="ts" generic="T extends ZodObjectOrWrapped">
import type { FormContext } from 'vee-validate'
import type { z } from 'zod'
import type { Config, ConfigItem, Dependency, Shape } from './interface'
import { Form } from '@/components/ui/form'
import { toTypedSchema } from '@/lib/zod-form'
import { computed } from 'vue'
import AutoFormField from './AutoFormField.vue'
import { provideDependencies } from './dependencies'
import { getObjectFields, type ZodObjectOrWrapped } from './utils'

const props = defineProps<{
  schema: T
  form?: FormContext<z.input<T>, z.output<T>>
  fieldConfig?: Config<z.input<T>>
  dependencies?: Dependency<z.input<T>>[]
}>()

const emits = defineEmits<{
  submit: [event: z.output<T>]
}>()

provideDependencies(computed(() => props.dependencies))

const shapes = computed(() => getObjectFields(props.schema))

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

const formComponent = computed(() => props.form ? 'form' : Form)
const formComponentProps = computed(() => {
  if (props.form) {
    return {
      onSubmit: props.form.handleSubmit(val => emits('submit', val)),
    }
  }
  else {
    const formSchema = toTypedSchema(props.schema)
    return {
      keepValues: true,
      validationSchema: formSchema,
      onSubmit: (val: z.output<T>) => emits('submit', val),
    }
  }
})
</script>

<template>
  <component
    :is="formComponent"
    method="post"
    v-bind="formComponentProps"
  >
    <slot name="customAutoForm" :fields="fields">
      <template v-for="(shape, key) of shapes" :key="key">
        <slot
          :shape="shape"
          :name="key.toString() as keyof z.input<T>"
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
