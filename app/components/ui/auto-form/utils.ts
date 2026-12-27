import { z } from 'zod'
import type { Shape } from './interface'
import { getBaseSchema, getFieldInfo } from '../../../lib/zod-form.ts'

export { getBaseSchema }

export type ZodObjectOrWrapped = z.ZodObject | z.ZodPipe<z.ZodObject, z.ZodType<Record<string, unknown>>>

/**
 * Beautify a camelCase string.
 * e.g. "myString" -> "My String"
 */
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
export function getIndexIfArray(string: string) {
  const indexRegex = /\[(\d+)\]/
  // Match the index
  const match = string.match(indexRegex)
  // Extract the index (number)
  const index = match?.[1] !== undefined ? Number.parseInt(match[1]) : undefined
  return index
}

export function getBaseType(schema: z.ZodType) {
  const type = getBaseSchema(schema).type
  return 'Zod' + type.charAt(0).toUpperCase() + type.slice(1)
}

export function getObjectFormSchema(schema: ZodObjectOrWrapped): z.ZodObject {
  return schema instanceof z.ZodPipe ? schema.in : schema
}

export function getFieldShape(item: z.ZodType): Shape {
  const schema = getBaseSchema(item)
  const info = getFieldInfo(item)
  return {
    schema,
    type: getBaseType(schema),
    default: info.default,
    options: schema instanceof z.ZodEnum ? schema.options.map(String) : undefined,
    required: info.required && !(item instanceof z.ZodNullable),
  }
}

export function getObjectFields(schema: ZodObjectOrWrapped): Record<string, Shape> {
  const shape = getObjectFormSchema(schema).shape
  return Object.fromEntries(Object.entries(shape).map(([name, item]) => {
    if (!(item instanceof z.ZodType))
      throw new TypeError(`Unsupported form schema for ${name}`)
    return [name, getFieldShape(item)]
  }))
}

function isIndex(value: unknown): value is number {
  return Number(value) >= 0
}
/**
 * Constructs a path with dot paths for arrays to use brackets to be compatible with vee-validate path syntax
 */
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

type NestedRecord = Record<string, unknown> | { [k: string]: NestedRecord }
/**
 * Checks if the path opted out of nested fields using `[fieldName]` syntax
 */
export function isNotNestedPath(path: string) {
  return /^\[.+\]$/.test(path)
}
function isObject(obj: unknown): obj is Record<string, unknown> {
  return obj !== null && !!obj && typeof obj === 'object' && !Array.isArray(obj)
}
function isContainerValue(value: unknown): value is Record<string, unknown> {
  return isObject(value) || Array.isArray(value)
}
function cleanupNonNestedPath(path: string) {
  if (isNotNestedPath(path))
    return path.replace(/\[|\]/g, '')

  return path
}

/**
 * Gets a nested property value from an object
 */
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

  if (isNotNestedPath(path))
    return object[cleanupNonNestedPath(path)] as TValue | undefined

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

type Booleanish = boolean | 'true' | 'false'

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

export function maybeBooleanishToBoolean(value?: Booleanish) {
  return value ? booleanishToBoolean(value) : undefined
}
