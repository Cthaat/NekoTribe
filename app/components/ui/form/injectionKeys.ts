/**
 * FormItem 依赖注入键定义。
 * 用于在 FormItem（provide）与 useFormField（inject）之间传递类型安全的表单项唯一基础 ID。
 */
import type { InjectionKey } from 'vue'

// 标识当前 FormItem 作用域唯一 ID 字符串的 Symbol 注入键
export const FORM_ITEM_INJECTION_KEY
  = Symbol() as InjectionKey<string>
