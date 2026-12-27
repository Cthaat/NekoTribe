import type { TypedSchema } from 'vee-validate';
import { z } from 'zod';

// AutoForm renders the input side of a transform, or the target of a preprocessor.
export function getBaseSchema(schema: z.ZodType): z.ZodType {
  if (schema instanceof z.ZodPipe) {
    const input = schema.in instanceof z.ZodTransform ? schema.out : schema.in;
    if (input instanceof z.ZodType) return getBaseSchema(input);
  }
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable ||
      schema instanceof z.ZodDefault || schema instanceof z.ZodPrefault ||
      schema instanceof z.ZodReadonly || schema instanceof z.ZodCatch ||
      schema instanceof z.ZodNonOptional) {
    const inner = schema.unwrap();
    if (inner instanceof z.ZodType) return getBaseSchema(inner);
  }
  return schema;
}

function fieldAt(schema: z.ZodType, path: string): z.ZodType | undefined {
  let field = schema;
  const keys = /^\[[^\]]+\]$/.test(path) ? [path.slice(1, -1)] : path.split(/\.|\[(\d+)\]/).filter(Boolean);
  for (const key of keys) {
    const base = getBaseSchema(field);
    if (base instanceof z.ZodObject && Object.hasOwn(base.shape, key)) {
      const child: unknown = base.shape[key];
      if (!(child instanceof z.ZodType)) return undefined;
      field = child;
    } else if (base instanceof z.ZodArray && /^\d+$/.test(key) && base.element instanceof z.ZodType) {
      field = base.element;
    } else {
      return undefined;
    }
  }
  return field;
}

function fieldErrors(issues: z.core.$ZodIssue[]) {
  const errors = new Map<string, string[]>();
  function collect(items: z.core.$ZodIssue[], prefix: PropertyKey[]) {
    for (const issue of items) {
      const path = [...prefix, ...issue.path];
      if (issue.code === 'invalid_union' && issue.errors.length) {
        for (const branch of issue.errors) collect(branch, path);
        if (!path.length) continue;
      }
      const name = z.core.toDotPath(path);
      const messages = errors.get(name) ?? [];
      messages.push(issue.message);
      errors.set(name, messages);
    }
  }
  collect(issues, []);
  return Array.from(errors, ([path, errors]) => ({ path, errors }));
}

// VeeValidate needs synchronous initial values even when validation is asynchronous.
function tryCast(schema: z.ZodType, value: unknown) {
  try {
    return schema.safeParse(value);
  } catch (error) {
    if (error instanceof z.core.$ZodAsyncError) return undefined;
    throw error;
  }
}

export function getFieldInfo(schema: z.ZodType) {
  const result = tryCast(schema, undefined);
  return { required: !result?.success, default: result?.data };
}

// A missing required field must not discard sibling defaults or overwrite invalid user input.
function withDefaults(schema: z.ZodType, value: unknown): unknown {
  if (value === undefined) {
    const result = tryCast(schema, undefined);
    if (result?.success) return result.data;
  }
  const base = getBaseSchema(schema);
  if (base instanceof z.ZodArray && Array.isArray(value) && base.element instanceof z.ZodType) {
    const element = base.element;
    return value.map(item => withDefaults(element, item));
  }
  if (!(base instanceof z.ZodObject) ||
      (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value)))) return value;
  const fields = new Map(Object.entries(value ?? {}));
  for (const [key, child] of Object.entries(base.shape)) {
    if (!(child instanceof z.ZodType)) continue;
    const next = withDefaults(child, fields.get(key));
    if (next !== undefined) fields.set(key, next);
  }
  return Object.fromEntries(fields);
}

export function toTypedSchema<T extends z.ZodType>(schema: T): TypedSchema<z.input<T>, z.output<T>> {
  return {
    __type: 'VVTypedSchema',
    async parse(values) {
      const result = await z.safeParseAsync(schema, values);
      return result.success
        ? { value: result.data, errors: [] }
        : { errors: fieldErrors(result.error.issues) };
    },
    cast(values) {
      const result = tryCast(schema, values);
      return (result?.success ? result.data : withDefaults(schema, values)) as z.input<T>;
    },
    describe(path) {
      const field = fieldAt(schema, path ?? '');
      return { exists: !!field, required: !!field && getFieldInfo(field).required };
    }
  };
}
