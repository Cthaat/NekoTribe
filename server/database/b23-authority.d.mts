import type { SchemaAdapter } from './schema.mjs';

interface B23Authority {
  migrationChecksums: Readonly<Record<string, string>>;
  assertSchemaReady(adapter: SchemaAdapter): Promise<void>;
}

export const legacyMigrationStepIds: ReadonlySet<string>;
export function configuredB23Authority(): Promise<B23Authority | null>;
export function verifiedB23SchemaAuthority(): Promise<B23Authority | null>;
