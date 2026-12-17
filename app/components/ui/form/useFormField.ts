/**
 * 表单字段上下文组合式函数（useFormField）。
 * 联合注入 vee-validate 的 FieldContext 与本地 FormItem 的唯一 ID，
 * 为 FormControl / FormLabel / FormDescription / FormMessage 提供响应式的校验状态及成套 ARIA 关联 ID。
 */
import { FieldContextKey, useFieldError, useIsFieldDirty, useIsFieldTouched, useIsFieldValid } from 'vee-validate'
import { inject } from 'vue'
import { FORM_ITEM_INJECTION_KEY } from './injectionKeys'

/**
 * 读取所属 `<FormField>` 与 `<FormItem>` 的上下文并派生无障碍 DOM ID 及字段校验状态。
 * 若在 `<FormField>` 外部调用将直接抛出异常，以尽早暴露误用。
 */
export function useFormField() {
  // 分别注入 vee-validate 字段上下文与 FormItem 提供的唯一基础 ID
  const fieldContext = inject(FieldContextKey)
  const fieldItemContext = inject(FORM_ITEM_INJECTION_KEY)

  // 运行时约束：必须在 <FormField> 后代组件中使用
  if (!fieldContext)
    throw new Error('useFormField should be used within <FormField>')

  const { name } = fieldContext
  const id = fieldItemContext

  // 订阅该字段的合法性、脏值、触碰态及首条校验错误文案
  const fieldState = {
    valid: useIsFieldValid(name),
    isDirty: useIsFieldDirty(name),
    isTouched: useIsFieldTouched(name),
    error: useFieldError(name),
  }

  // 返回字段元信息、成套语义化无障碍元素 ID 及响应式校验状态
  return {
    id,
    name,
    formItemId: `${id}-form-item`,
    formDescriptionId: `${id}-form-item-description`,
    formMessageId: `${id}-form-item-message`,
    ...fieldState,
  }
}
