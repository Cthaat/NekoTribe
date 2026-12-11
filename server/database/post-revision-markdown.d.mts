import type { SchemaAdapter } from './schema.mjs';

export function postRevisionMarkdownState(adapter: SchemaAdapter): Promise<'ready' | 'absent'>;
