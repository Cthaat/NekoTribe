// AutoForm 跨字段依赖联动引擎：通过 Reka UI context 在 AutoForm 与各层级 AutoFormField 间共享依赖规则，
// 监听源字段值（sourceField）变化并动态计算目标字段的禁用（DISABLES）、隐藏（HIDES）、必填（REQUIRES）及选项覆盖（SETS_OPTIONS）状态。
import type { Ref } from 'vue'
import type * as z from 'zod/v3'
import { createContext } from 'reka-ui'
import { useFieldValue, useFormValues } from 'vee-validate'
import { computed, ref, watch } from 'vue'
import { type Dependency, DependencyType, type EnumValues } from './interface'
import { getFromPath, getIndexIfArray } from './utils'

// 创建 AutoFormDependencies 上下文对：AutoForm 根组件 provide 规则列表，AutoFormField 调用 inject 获取
export const [injectDependencies, provideDependencies] = createContext<Ref<Dependency<z.infer<z.AnyZodObject>>[] | undefined>>('AutoFormDependencies')

// 为指定字段路径订阅并计算所有关联依赖规则的实时状态（必须在 <AutoForm> 内调用）
export default function useDependencies(
  fieldName: string,
) {
  const form = useFormValues()
  // parsed test[0].age => test.age
  // 归一化数组下标，使数组内每一行都能命中以无下标路径声明的 targetField 依赖规则
  const currentFieldName = fieldName.replace(/\[\d+\]/g, '')
  const currentFieldValue = useFieldValue<unknown>(fieldName)

  // 防御性校验：确保存在 vee-validate 表单上下文，避免脱离 AutoForm 静默失效
  if (!form)
    throw new Error('useDependencies should be used within <AutoForm>')

  const dependencies = injectDependencies()
  // 当前字段由依赖规则驱动的四类派生状态
  const isDisabled = ref(false)
  const isHidden = ref(false)
  const isRequired = ref(false)
  const overrideOptions = ref<EnumValues | undefined>()

  // 仅筛选 targetField 匹配当前归一化字段名的依赖规则集合
  const currentFieldDependencies = computed(() => dependencies.value?.filter(
    dependency => dependency.targetField === currentFieldName,
  ))

  // 根据依赖规则读取源字段当前值：若源字段与目标字段位于同一数组元素下，则对齐到当前下标读取同行字段值
  function getSourceValue(dep: Dependency<z.infer<z.AnyZodObject>>) {
    const source = dep.sourceField as string
    const index = getIndexIfArray(fieldName) ?? -1
    const [sourceLast, ...sourceInitial] = source.split('.').toReversed()
    const [_targetLast, ...targetInitial] = (dep.targetField as string).split('.').toReversed()

    // 同数组项内联动：复用当前 fieldName 含下标的前缀路径，避免误读整个数组根路径
    if (index >= 0 && sourceInitial.join(',') === targetInitial.join(',')) {
      const [_currentLast, ...currentInitial] = fieldName.split('.').toReversed()
      return getFromPath(form.value, currentInitial.join('.') + sourceLast)
    }

    return getFromPath(form.value, source)
  }

  // 提取所有相关源字段的值快照，作为下方深度 watch 的响应式依赖源
  const sourceFieldValues = computed(() => currentFieldDependencies.value?.map(dep => getSourceValue(dep)))

  // 每轮重算前将全部派生状态复位，避免旧条件不满足后残留脏状态
  const resetConditionState = () => {
    isDisabled.value = false
    isHidden.value = false
    isRequired.value = false
    overrideOptions.value = undefined
  }

  // 源字段值或依赖规则变更时立即全量重算目标字段的禁用/必填/隐藏/选项覆盖状态
  watch([sourceFieldValues, dependencies], () => {
    resetConditionState()
    currentFieldDependencies.value?.forEach((dep) => {
      const sourceValue = getSourceValue(dep)
      const conditionMet = dep.when(sourceValue, currentFieldValue.value)

      switch (dep.type) {
        case DependencyType.DISABLES:
          if (conditionMet)
            isDisabled.value = true

          break
        case DependencyType.REQUIRES:
          if (conditionMet)
            isRequired.value = true

          break
        case DependencyType.HIDES:
          if (conditionMet)
            isHidden.value = true

          break
        case DependencyType.SETS_OPTIONS:
          if (conditionMet)
            overrideOptions.value = dep.options

          break
      }
    })
  }, { immediate: true, deep: true })

  return {
    isDisabled,
    isHidden,
    isRequired,
    overrideOptions,
  }
}
