/**
 * 表单（Form）UI 原语桶式导出入口。
 * 汇聚本地无障碍布局子组件、FormItem 注入键，以及 vee-validate 的 Form / Field / FieldArray 核心组件。
 */
export { default as FormControl } from './FormControl.vue'
export { default as FormDescription } from './FormDescription.vue'
export { default as FormItem } from './FormItem.vue'
export { default as FormLabel } from './FormLabel.vue'
export { default as FormMessage } from './FormMessage.vue'
export { FORM_ITEM_INJECTION_KEY } from './injectionKeys'
export { Form, Field as FormField, FieldArray as FormFieldArray } from 'vee-validate'
