// AutoForm 核心类型契约定义：涵盖字段基础入参（FieldProps）、Zod 解析元数据（Shape）、
// 递归字段配置树（Config / ConfigItem）以及跨字段条件依赖规则（Dependency / DependencyType）。
import type { Component, InputHTMLAttributes } from 'vue'
import type { z, ZodAny } from 'zod/v3'
import type { INPUT_COMPONENTS } from './constant'

// 所有基础字段子组件（Input / Number / Boolean / Date / Enum / File）共享的统一 Props 契约
export interface FieldProps {
  fieldName: string
  label?: string
  required?: boolean
  config?: ConfigItem
  disabled?: boolean
}

// 从单个 Zod 字段定义解析出的渲染描述元信息，由 AutoForm 与 AutoFormFieldObject 生成
export interface Shape {
  type: string
  default?: unknown
  required?: boolean
  options?: string[]
  schema?: ZodAny
}

// 内置支持的所有字段控件键名与 Vue 组件映射契约
export interface InputComponents {
  date: Component
  select: Component
  radio: Component
  checkbox: Component
  switch: Component
  textarea: Component
  number: Component
  string: Component
  file: Component
  array: Component
  object: Component
}

// 叶子字段的展示与控件覆写配置项（标签文案、描述、指定组件或原生 input 属性）
export interface ConfigItem {
  /** Value for the `FormLabel` */
  label?: string
  /** Value for the `FormDescription` */
  description?: string
  /** Pick which component to be rendered. */
  component?: keyof typeof INPUT_COMPONENTS | Component
  /** Hide `FormLabel`. */
  hideLabel?: boolean
  inputProps?: InputHTMLAttributes
}

// Define a type to unwrap an array
// 工具类型：解包数组元素类型，用于为 ZodArray 字段配置其子项 Config
type UnwrapArray<T> = T extends (infer U)[] ? U : never

// 与 Zod 推断出的 SchemaType 结构同构的递归配置类型：对象递归嵌套 Config，数组解包元素配置，叶子落到 ConfigItem
export type Config<SchemaType extends object> = {
  // If SchemaType.key is an object, create a nested Config, otherwise ConfigItem
  [Key in keyof SchemaType]?:
  SchemaType[Key] extends unknown[]
    ? UnwrapArray<Config<SchemaType[Key]>>
    : SchemaType[Key] extends object
      ? Config<SchemaType[Key]>
      : ConfigItem;
}

// 跨字段联动动作枚举：分别控制目标字段的禁用、必填、隐藏与动态枚举选项覆盖
export enum DependencyType {
  DISABLES,
  REQUIRES,
  HIDES,
  SETS_OPTIONS,
}

// 依赖规则公共基类：描述「源字段 -> 目标字段」映射及条件判定函数 when
interface BaseDependency<SchemaType extends z.infer<z.AnyZodObject>> {
  sourceField: keyof SchemaType
  type: DependencyType
  targetField: keyof SchemaType
  when: (sourceFieldValue: unknown, targetFieldValue: unknown) => boolean
}

// 布尔状态类依赖（禁用/必填/隐藏），无需额外附加参数
export type ValueDependency<SchemaType extends z.infer<z.AnyZodObject>> =
  BaseDependency<SchemaType> & {
    type:
      | DependencyType.DISABLES
      | DependencyType.REQUIRES
      | DependencyType.HIDES
  }

// 非空只读字符串元组，保证动态覆盖的枚举选项至少包含一个有效项
export type EnumValues = readonly [string, ...string[]]

// 选项覆盖类依赖：当 when 条件命中时，用 options 替换目标枚举字段的可选列表
export type OptionsDependency<
  SchemaType extends z.infer<z.AnyZodObject>,
> = BaseDependency<SchemaType> & {
  type: DependencyType.SETS_OPTIONS

  // Partial array of values from sourceField that will trigger the dependency
  options: EnumValues
}

// AutoForm dependencies 入参接受的完整联合依赖规则类型
export type Dependency<SchemaType extends z.infer<z.AnyZodObject>> =
  | ValueDependency<SchemaType>
  | OptionsDependency<SchemaType>
