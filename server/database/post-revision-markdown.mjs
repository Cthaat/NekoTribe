// 帖子修订与 Markdown 扩展表（N_POST_MARKDOWN）的数据库状态探测模块。
// 用于在读取或归档帖子 Markdown 时区分“表已完整就绪”与“未升级旧库的明确缺失”，对任何半迁移或同名对象遮蔽状态直接中止报错。
import { checkSchema } from './schema.mjs';

// Missing is a supported old schema only when the table, its aliases and
// any migration receipt are positively absent. Every other case aborts.
// 检查 post-markdown 特性状态：已就绪返回 'ready'；仅当未建表、无账本记录且数据字典中不存在同名对象/公有同义词时返回 'absent'。
export async function postRevisionMarkdownState(adapter) {
  const [step, extra] = await checkSchema(adapter, 'post-markdown');
  // 校验特性仅包含唯一的预期步骤 t25-post-markdown，防止配置漂移。
  if (extra || step?.id !== 't25-post-markdown') throw new Error('Markdown schema unavailable');
  if (step.status === 'ready') return 'ready';
  // 若状态既非 missing 或迁移账本中已留有记录（说明表被异常删除或损坏），拒绝按旧库降级。
  if (step.status !== 'missing' || step.recorded) throw new Error('Markdown schema unavailable');

  // 二次核查当前用户对象与公有同义词，排除视图/同义词遮蔽或非表形态的 N_SCHEMA_MIGRATIONS 干扰。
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
