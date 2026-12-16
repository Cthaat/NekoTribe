/**
 * 频道消息与线程可见性动态构造模块。
 * 在运行时探测 `N_CHAT_MESSAGES.THREAD_ROOT_ID` 列及迁移表状态，结合部署时钟证明，
 * 为频道消息列表读取与线程消息写入生成统一的 SQL 过滤谓词、绑定变量和回复计数投影。
 */
import type { Connection } from 'oracledb';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2One } from '~/server/utils/v2';
import { channelManagementRoles, verifiedChannelClock } from './chat-channel-visibility';

// 探测当前 Schema 的线程列结构与迁移表状态：
// 1 = THREAD_ROOT_ID 列符合 NUMBER(19,0) 可空常规列定义；
// 0 = 尚未引入线程结构且无迁移表；
// 2 = 无线程列但存在迁移表（需二次确认是否误记录迁移）；
// -1 = Schema 切换异常、列定义漂移或同名非表对象冲突。
const schemaProbe = `SELECT CASE
  WHEN SYS_CONTEXT('USERENV','CURRENT_SCHEMA') <> USER OR NOT EXISTS (
    SELECT 1 FROM user_tables WHERE table_name='N_CHAT_MESSAGES' AND temporary='N'
  ) THEN -1
  WHEN EXISTS (SELECT 1 FROM user_tab_cols WHERE table_name='N_CHAT_MESSAGES' AND column_name='THREAD_ROOT_ID'
    AND data_type='NUMBER' AND data_precision=19 AND data_scale=0 AND nullable='Y'
    AND hidden_column='NO' AND virtual_column='NO') THEN 1
  WHEN EXISTS (SELECT 1 FROM user_tab_cols WHERE table_name='N_CHAT_MESSAGES' AND column_name='THREAD_ROOT_ID') THEN -1
  WHEN EXISTS (SELECT 1 FROM user_tables WHERE table_name='N_SCHEMA_MIGRATIONS' AND temporary='N') THEN 2
  WHEN EXISTS (SELECT 1 FROM user_objects WHERE object_name='N_SCHEMA_MIGRATIONS')
    OR EXISTS (SELECT 1 FROM all_synonyms WHERE owner='PUBLIC' AND synonym_name='N_SCHEMA_MIGRATIONS') THEN -1
  ELSE 0 END AS state FROM dual`;

// Aliases passed to these builders are literals from repository queries.
/** 生成存储层线程父子一致性守卫 SQL：非顶层消息必须关联同频道同群组内未删除的顶层根消息。 */
export function storedThreadRootGuard(alias: string): string {
  return `AND (${alias}.thread_root_id IS NULL OR EXISTS (
    SELECT 1 FROM n_chat_messages tr WHERE tr.message_id=${alias}.thread_root_id
      AND tr.channel_id=${alias}.channel_id AND tr.group_id=${alias}.group_id
      AND tr.is_deleted=0 AND tr.thread_root_id IS NULL
  ))`;
}

/** 生成单条消息的时间窗口与作者可见性谓词（入群后消息、作者公开资料有效、双方未拉黑）。 */
function readableAt(alias: string): string {
  return `SYS_EXTRACT_UTC(FROM_TZ(${alias}.created_at,:thread_channel_offset))
    >= SYS_EXTRACT_UTC(FROM_TZ(tgm.joined_at,:thread_member_offset))
    AND EXISTS (SELECT 1 FROM v_user_profile_public ta WHERE ta.user_id=${alias}.author_id)
    AND NOT EXISTS (SELECT 1 FROM n_user_blocks tb
      WHERE (tb.user_id=:thread_viewer AND tb.target_user_id=${alias}.author_id)
         OR (tb.user_id=${alias}.author_id AND tb.target_user_id=:thread_viewer))`;
}

/** 频道消息读/写路径共享的可见性谓词与投影能力描述符。 */
export interface ChannelReadVisibility {
  /** 绑定至 SQL 谓词中的查看者与双时区偏移参数。 */
  binds: Record<string, number | string>;
  /** 标识部署时钟与当前访问窗口证明是否完备（false 时拒绝线程级读取）。 */
  grantProven: boolean;
  /** 频道主时间线消息过滤谓词。 */
  predicate: (alias: string) => string;
  /** 线程上下文（根消息与回复）严格过滤谓词。 */
  threadPredicate: (alias: string) => string;
  /** 被引用消息（reply_to）的可见性过滤谓词。 */
  quotePredicate: (alias: string) => string;
  /** 追加 `thread_root_id` 与可见 `thread_reply_count` 的 SELECT 投影片段。 */
  project: (alias: string) => string;
}

/**
 * 探测数据库线程 Schema 并为指定查看者构造频道读取可见性策略。
 * 当数据库尚未迁移至线程版本时返回 `null`（调用方回退至旧版无线程查询）；
 * 若 Schema 处于损坏/半迁移状态则抛出 503。
 */
export async function channelReadVisibility(connection: Connection, userId: number): Promise<ChannelReadVisibility | null> {
  try {
    const state = (await v2One(connection, schemaProbe))?.STATE;
    if (state === 0) return null;
    if (state === 2) {
      // 存在迁移表但尚未有 THREAD_ROOT_ID 列：仅当两条线程迁移均未执行时视为合法的旧版 Schema。
      const row = await v2One(connection, `SELECT COUNT(*) AS total FROM n_schema_migrations
        WHERE step_id IN ('b22-chat-thread-root','b22-chat-thread-roster')`);
      if (row?.TOTAL === 0) return null;
    }
    if (state !== 1) v2ServiceUnavailable();
    const clock = verifiedChannelClock();
    // 普通消息定义：无父线程且名下不存在任何线程子回复（时钟证明缺失时仅放行此类消息，防止泄露线程内容）。
    const ordinary = (m: string) => `${m}.thread_root_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM n_chat_messages child WHERE child.thread_root_id=${m}.message_id
        AND child.channel_id=${m}.channel_id AND child.group_id=${m}.group_id
    )`;
    // 完整线程访问校验：核验频道、群组、成员状态、查看者账号状态、私有频道管理角色、消息与根消息双向可读性。
    const threadAccess = (m: string) => `EXISTS (
      SELECT 1 FROM n_chat_channels tc
      JOIN n_groups tg ON tg.group_id=tc.group_id AND tg.is_active=1 AND tg.is_deleted=0
      JOIN n_group_members tgm ON tgm.group_id=tc.group_id AND tgm.user_id=:thread_viewer
        AND tgm.status IN ('active','muted')
      JOIN n_users tv ON tv.user_id=tgm.user_id AND tv.is_active=1 AND tv.status='active'
      WHERE tc.channel_id=${m}.channel_id AND tc.group_id=${m}.group_id AND tc.is_deleted=0
      AND (tc.is_private=0 OR tgm.role IN (${channelManagementRoles}))
      AND ${readableAt(m)}
      AND (${m}.thread_root_id IS NULL OR EXISTS (
        SELECT 1 FROM n_chat_messages tr WHERE tr.message_id=${m}.thread_root_id
          AND tr.channel_id=${m}.channel_id AND tr.group_id=${m}.group_id
          AND tr.is_deleted=0 AND tr.thread_root_id IS NULL AND ${readableAt('tr')}
      )))`;
    const predicate = (m: string) => clock
      ? `AND ((${ordinary(m)}) OR ${threadAccess(m)})`
      : `AND ${ordinary(m)}`;
    // 缺少时钟证明时彻底阻断线程消息与回复计数查询（AND 1=0）。
    const threadPredicate = (m: string) => clock ? `AND ${threadAccess(m)}` : 'AND 1=0';
    return {
      binds: clock ? {
        thread_viewer: userId, thread_channel_offset: clock.channelOffset, thread_member_offset: clock.memberOffset
      } : {},
      grantProven: clock !== null,
      predicate,
      threadPredicate,
      quotePredicate: m => clock ? threadPredicate(m) : `AND ${ordinary(m)}`,
      project: m => !clock ? `, ${m}.thread_root_id, 0 AS thread_reply_count`
        : `, ${m}.thread_root_id, CASE WHEN ${m}.thread_root_id IS NULL THEN (
        SELECT COUNT(*) FROM n_chat_messages child WHERE child.thread_root_id=${m}.message_id
          AND child.channel_id=${m}.channel_id AND child.group_id=${m}.group_id
          AND child.is_deleted=0 ${threadPredicate('child')}
      ) ELSE 0 END AS thread_reply_count`
    };
  } catch {
    v2ServiceUnavailable();
  }
}
