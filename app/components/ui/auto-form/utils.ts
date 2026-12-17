// AutoForm 工具函数集：提供 Zod v3 schema 递归解包（类型/默认值/对象层）、字段名称可读化、
// vee-validate 路径规范化与深层取值（getFromPath）以及 HTML Booleanish 属性安全转换。
import type { z } from 'zod/v3'

// TODO: This should support recursive ZodEffects but TypeScript doesn't allow circular type definitions.
// AutoForm 顶层允许接收的 Zod 定义：裸 ZodObject 或外层附带 refine/transform 的 ZodEffects
export type ZodObjectOrWrapped =
  | z.AnyZodObject
  | z.ZodEffects<z.AnyZodObject>

/**
 * Beautify a camelCase string.
 * e.g. "myString" -> "My String"
 */
// 将字段名转换为人类可读的标签文案：剔除数组下标片段，在驼峰大写前插入空格并首字母大写
export function beautifyObjectName(string: string) {
  // Remove bracketed indices
  // if numbers only return the string
  let output = string.replace(/\[\d+\]/g, '').replace(/([A-Z])/g, ' $1')
  output = output.charAt(0).toUpperCase() + output.slice(1)
  return output
}

/**
 * Parse string and extract the index
 * @param string
 * @returns index or undefined
 */
// 从类似 "items[2].name" 的字段路径中提取首个数组数字索引；不含数组下标时返回 undefined
export function getIndexIfArray(string: string) {
  const indexRegex = /\[(\d+)\]/
  // Match the index
  const match = string.match(indexRegex)
  // Extract the index (number)
  const index = match?.[1] !== undefined ? Number.parseInt(match[1]) : undefined
  return index
}

/**
 * Get the lowest level Zod type.
 * This will unpack optionals, refinements, etc.
 */
// 递归剥离 ZodOptional/ZodNullable/ZodDefault（innerType）与 ZodEffects（schema）包装层，返回最内层基础 schema
export function getBaseSchema<
  ChildType extends z.ZodAny | z.AnyZodObject = z.ZodAny,
>(schema: ChildType | z.ZodEffects<ChildType>): ChildType | null {
  if (!schema)
    return null
  if ('innerType' in schema._def)
    return getBaseSchema(schema._def.innerType as ChildType)

  if ('schema' in schema._def)
    return getBaseSchema(schema._def.schema as ChildType)

  return schema as ChildType
}

/**
 * Get the type name of the lowest level Zod type.
 * This will unpack optionals, refinements, etc.
 */
// 获取解包后最底层 Zod schema 的 _def.typeName（用于映射 DEFAULT_ZOD_HANDLERS）
export function getBaseType(schema: z.ZodAny) {
  const baseSchema = getBaseSchema(schema)
  return baseSchema ? baseSchema._def.typeName : ''
}

/**
 * Search for a "ZodDefault" in the Zod stack and return its value.
 */
// 沿 Zod 包装链向下查找首个 ZodDefault 节点并执行其 defaultValue() 工厂函数返回默认值
export function getDefaultValueInZodStack(schema: z.ZodAny): unknown {
  const typedSchema = schema as unknown as z.ZodDefault<
    z.ZodNumber | z.ZodString
  >

  if (typedSchema._def.typeName === 'ZodDefault')
    return typedSchema._def.defaultValue()

  if ('innerType' in typedSchema._def) {
    return getDefaultValueInZodStack(
      typedSchema._def.innerType as unknown as z.ZodAny,
    )
  }
  if ('schema' in typedSchema._def) {
    return getDefaultValueInZodStack(
      (typedSchema._def as { schema: z.ZodAny }).schema,
    )
  }

  return undefined
}

// 递归剥离顶层 ZodEffects（如 .refine/.superRefine），提取用于遍历字段的底层 ZodObject
export function getObjectFormSchema(
  schema: ZodObjectOrWrapped,
): z.AnyZodObject {
  if (schema?._def.typeName === 'ZodEffects') {
    const typedSchema = schema as z.ZodEffects<z.AnyZodObject>
    return getObjectFormSchema(typedSchema._def.schema)
  }
  return schema as z.AnyZodObject
}

// 判断路径片段是否为非负数组下标（配合 normalizeFormPath 将 `.0` 转为 `[0]`）
function isIndex(value: unknown): value is number {
  return Number(value) >= 0
}
/**
 * Constructs a path with dot paths for arrays to use brackets to be compatible with vee-validate path syntax
 */
// 将点分隔路径中的数字下标改写为中括号语法（如 a.0.b -> a[0].b），兼容 vee-validate 路径规范
export function normalizeFormPath(path: string): string {
  const pathArr = path.split('.')
  if (!pathArr.length)
    return ''

  let fullPath = String(pathArr[0])
  for (let i = 1; i < pathArr.length; i++) {
    if (isIndex(pathArr[i])) {
      fullPath += `[${pathArr[i]}]`
      continue
    }

    fullPath += `.${pathArr[i]}`
  }

  return fullPath
}

// 可递归索引的表单值对象类型，供 getFromPath 进行深层路径读取
type NestedRecord = Record<string, unknown> | { [k: string]: NestedRecord }
/**
 * Checks if the path opted out of nested fields using `[fieldName]` syntax
 */
// 判断路径是否采用 `[flatKey]` 语法显式声明为非嵌套扁平键名
export function isNotNestedPath(path: string) {
  return /^\[.+\]$/.test(path)
}
// 判断值是否为非数组普通对象
function isObject(obj: unknown): obj is Record<string, unknown> {
  return obj !== null && !!obj && typeof obj === 'object' && !Array.isArray(obj)
}
// 判断值是否为可继续下钻访问属性的对象或数组容器
function isContainerValue(value: unknown): value is Record<string, unknown> {
  return isObject(value) || Array.isArray(value)
}
// 去除 `[flatKey]` 语法两侧的方括号，还原对象上的原始属性名
function cleanupNonNestedPath(path: string) {
  if (isNotNestedPath(path))
    return path.replace(/\[|\]/g, '')

  return path
}

/**
 * Gets a nested property value from an object
 */
// 按点路径与数组下标混合语法（如 `user.items[0].name`）安全读取嵌套属性值，缺失时返回 fallback
export function getFromPath<TValue = unknown>(object: NestedRecord | undefined, path: string): TValue | undefined
export function getFromPath<TValue = unknown, TFallback = TValue>(
  object: NestedRecord | undefined,
  path: string,
  fallback?: TFallback,
): TValue | TFallback
export function getFromPath<TValue = unknown, TFallback = TValue>(
  object: NestedRecord | undefined,
  path: string,
  fallback?: TFallback,
): TValue | TFallback | undefined {
  if (!object)
    return fallback

  // 非嵌套扁平键直接按单层属性读取，避免按点号误拆
  if (isNotNestedPath(path))
    return object[cleanupNonNestedPath(path)] as TValue | undefined

  // 将路径拆分为属性名与数字下标序列并逐层归约，任一层缺失即短路回退至 fallback
  const resolvedValue = (path || '')
    .split(/\.|\[(\d+)\]/)
    .filter(Boolean)
    .reduce((acc, propKey) => {
      if (isContainerValue(acc) && propKey in acc)
        return acc[propKey]

      return fallback
    }, object as unknown)

  return resolvedValue as TValue | undefined
}

// 兼容 HTML 属性中可能出现的布尔值或其字符串字面量形式
type Booleanish = boolean | 'true' | 'false'

// 将 Booleanish 规范化为严格 boolean 值，供 Reka UI 组件的 disabled 等属性消费
export function booleanishToBoolean(value: Booleanish) {
  switch (value) {
    case 'true':
    case true:
      return true
    case 'false':
    case false:
      return false
  }
}

// 可选 Booleanish 转换：未提供值时保留 undefined，避免覆盖外层传入的默认禁用状态
export function maybeBooleanishToBoolean(value?: Booleanish) {
  return value ? booleanishToBoolean(value) : undefined
}
