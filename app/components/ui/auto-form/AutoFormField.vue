<!--
  自动表单字段分发器（AutoFormField）：根据字段配置与 Zod 类型动态选择具体字段控件组件，并应用跨字段依赖联动。
  解析优先级：若 config.component 合法，则优先使用映射表内置名或自定义 Vue 组件；否则按 shape.type 查 DEFAULT_ZOD_HANDLERS 回退。
  联动行为：接入 useDependencies 实时响应 HIDES（整项卸载）、DISABLES、REQUIRES（与 schema 必填求并集）及 SETS_OPTIONS（覆盖枚举项）。
-->
<script setup lang="ts" generic="U extends ZodAny">
import type { ZodAny } from 'zod/v3'
import type { Config, ConfigItem, Shape } from './interface'
import { computed } from 'vue'
import { DEFAULT_ZOD_HANDLERS, INPUT_COMPONENTS } from './constant'
import useDependencies from './dependencies'

// 字段分发入参：fieldName 支持点路径与数组下标路径（如 items[0].name）
const props = defineProps<{
  fieldName: string
  shape: Shape
  config?: ConfigItem | Config<U>
}>()

// 运行时类型守卫：区分普通字段的 ConfigItem（含 component 声明）与嵌套对象/数组的子级 Config 映射
function isValidConfig(config: unknown): config is ConfigItem {
  return (
    typeof config === 'object' &&
    config !== null &&
    'component' in config &&
    !!(config as ConfigItem).component
  )
}

// 仅当字段为复合结构（对象或数组）时透传底层 schema，供子组件递归拆解内部 shape
const delegatedProps = computed(() => {
  if (['ZodObject', 'ZodArray'].includes(props.shape?.type))
    return { schema: props.shape?.schema }
  return undefined
})

// 按底层 Zod 类型名称查找默认渲染组件（如 ZodString -> AutoFormFieldInput）
const defaultComponent = computed(() => {
  const handler = DEFAULT_ZOD_HANDLERS[props.shape.type]
  return handler ? INPUT_COMPONENTS[handler] : undefined
})

// 订阅当前字段作为 targetField 的全部联动依赖状态
const { isDisabled, isHidden, isRequired, overrideOptions } = useDependencies(props.fieldName)
</script>

<template>
  <component
    :is="isValidConfig(config)
      ? typeof config.component === 'string'
        ? INPUT_COMPONENTS[config.component!]
        : config.component
      : defaultComponent "
    v-if="!isHidden"
    :field-name="fieldName"
    :label="shape.schema?.description"
    :required="isRequired || shape.required"
    :options="overrideOptions || shape.options"
    :disabled="isDisabled"
    :config="config"
    v-bind="delegatedProps"
  >
    <slot />
  </component>
</template>
