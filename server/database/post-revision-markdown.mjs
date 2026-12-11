import { checkSchema } from './schema.mjs';

// Missing is a supported old schema only when the table, its aliases and
// any migration receipt are positively absent. Every other case aborts.
export async function postRevisionMarkdownState(adapter) {
  const [step, extra] = await checkSchema(adapter, 'post-markdown');
  if (extra || step?.id !== 't25-post-markdown') throw new Error('Markdown schema unavailable');
  if (step.status === 'ready') return 'ready';
  if (step.status !== 'missing' || step.recorded) throw new Error('Markdown schema unavailable');

  const { rows } = await adapter.execute(`
    SELECT 1 FROM (
      SELECT object_name FROM user_objects
      WHERE object_name = 'N_POST_MARKDOWN'
        OR (object_name = 'N_SCHEMA_MIGRATIONS' AND object_type <> 'TABLE')
      UNION ALL
      SELECT synonym_name FROM all_synonyms
      WHERE owner = 'PUBLIC' AND synonym_name IN ('N_POST_MARKDOWN', 'N_SCHEMA_MIGRATIONS')
    ) WHERE ROWNUM = 1
  `);
  if (!Array.isArray(rows) || rows.length !== 0) throw new Error('Markdown schema unavailable');
  return 'absent';
}
