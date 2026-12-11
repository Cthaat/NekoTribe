import type { Connection } from 'oracledb';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2One } from '~/server/utils/v2';
import { channelManagementRoles, verifiedChannelClock } from './chat-channel-visibility';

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
export function storedThreadRootGuard(alias: string): string {
  return `AND (${alias}.thread_root_id IS NULL OR EXISTS (
    SELECT 1 FROM n_chat_messages tr WHERE tr.message_id=${alias}.thread_root_id
      AND tr.channel_id=${alias}.channel_id AND tr.group_id=${alias}.group_id
      AND tr.is_deleted=0 AND tr.thread_root_id IS NULL
  ))`;
}

function readableAt(alias: string): string {
  return `SYS_EXTRACT_UTC(FROM_TZ(${alias}.created_at,:thread_channel_offset))
    >= SYS_EXTRACT_UTC(FROM_TZ(tgm.joined_at,:thread_member_offset))
    AND EXISTS (SELECT 1 FROM v_user_profile_public ta WHERE ta.user_id=${alias}.author_id)
    AND NOT EXISTS (SELECT 1 FROM n_user_blocks tb
      WHERE (tb.user_id=:thread_viewer AND tb.target_user_id=${alias}.author_id)
         OR (tb.user_id=${alias}.author_id AND tb.target_user_id=:thread_viewer))`;
}

export interface ChannelReadVisibility {
  binds: Record<string, number | string>;
  grantProven: boolean;
  predicate: (alias: string) => string;
  threadPredicate: (alias: string) => string;
  quotePredicate: (alias: string) => string;
  project: (alias: string) => string;
}

export async function channelReadVisibility(connection: Connection, userId: number): Promise<ChannelReadVisibility | null> {
  try {
    const state = (await v2One(connection, schemaProbe))?.STATE;
    if (state === 0) return null;
    if (state === 2) {
      const row = await v2One(connection, `SELECT COUNT(*) AS total FROM n_schema_migrations
        WHERE step_id IN ('b22-chat-thread-root','b22-chat-thread-roster')`);
      if (row?.TOTAL === 0) return null;
    }
    if (state !== 1) v2ServiceUnavailable();
    const clock = verifiedChannelClock();
    const ordinary = (m: string) => `${m}.thread_root_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM n_chat_messages child WHERE child.thread_root_id=${m}.message_id
        AND child.channel_id=${m}.channel_id AND child.group_id=${m}.group_id
    )`;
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
