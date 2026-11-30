package server

import (
	"context"
	"database/sql"
	"strings"
)

type chatThreadQueryer interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

// Legacy operations must recognize stored replies even when new writes are disabled.
const chatThreadLegacySchemaSQL = `SELECT
CASE WHEN SYS_CONTEXT('USERENV','CURRENT_SCHEMA')=USER
AND EXISTS (SELECT 1 FROM user_tables WHERE table_name='N_CHAT_MESSAGES' AND temporary='N')
THEN CASE
WHEN EXISTS (SELECT 1 FROM user_tab_cols WHERE table_name='N_CHAT_MESSAGES' AND column_name='THREAD_ROOT_ID'
 AND data_type='NUMBER' AND data_precision=19 AND data_scale=0 AND nullable='Y'
 AND hidden_column='NO' AND virtual_column='NO') THEN 1
WHEN EXISTS (SELECT 1 FROM user_tab_cols WHERE table_name='N_CHAT_MESSAGES' AND column_name='THREAD_ROOT_ID') THEN -1
WHEN EXISTS (SELECT 1 FROM user_tables WHERE table_name='N_SCHEMA_MIGRATIONS' AND temporary='N') THEN 2
WHEN EXISTS (SELECT 1 FROM user_objects WHERE object_name='N_SCHEMA_MIGRATIONS')
 OR EXISTS (SELECT 1 FROM all_synonyms WHERE owner='PUBLIC' AND synonym_name='N_SCHEMA_MIGRATIONS') THEN -1
ELSE 0 END ELSE -1 END FROM dual`

const chatThreadLegacyLedgerSQL = `SELECT COUNT(*) FROM n_schema_migrations WHERE step_id LIKE 'b22-chat-thread-%'`

func chatThreadColumn(ctx context.Context, q chatThreadQueryer) (bool, error) {
	var state int
	if err := q.QueryRowContext(ctx, chatThreadLegacySchemaSQL).Scan(&state); err != nil {
		return false, errChatThreadUnavailable
	}
	switch state {
	case 0:
		return false, nil
	case 1:
		return true, nil
	case 2:
		var recorded int
		if q.QueryRowContext(ctx, chatThreadLegacyLedgerSQL).Scan(&recorded) == nil && recorded == 0 {
			return false, nil
		}
	}
	return false, errChatThreadUnavailable
}

// The alias is supplied only by fixed repository queries. The same structural
// rule applies to an item, its quoted target, its summary and its delivery.
func chatThreadRootGuard(alias string) string {
	return ` AND (` + alias + `.thread_root_id IS NULL OR EXISTS (
 SELECT 1 FROM n_chat_messages tr WHERE tr.message_id=` + alias + `.thread_root_id
 AND tr.channel_id=` + alias + `.channel_id AND tr.group_id=` + alias + `.group_id
 AND tr.is_deleted=0 AND tr.thread_root_id IS NULL))`
}

func chatThreadLegacyLockSQL(query string, view chatThreadViewer) string {
	query = strings.Replace(query, "FROM n_chat_messages", "FROM n_chat_messages m", 1)
	return strings.Replace(query, " FOR UPDATE", view.guard("m")+" FOR UPDATE", 1)
}

func chatThreadLegacyChannelSQL(query string, threaded bool, view chatThreadViewer) string {
	if !threaded {
		return query
	}
	query = strings.Replace(query, "m.is_deleted=0", "m.is_deleted=0"+view.guard("m"), 1)
	return strings.Replace(query, "lm.message_id=c.last_message_id", `lm.message_id=(
 SELECT MAX(ml.message_id) FROM n_chat_messages ml
 WHERE ml.channel_id=c.channel_id AND ml.group_id=c.group_id AND ml.is_deleted=0`+view.guard("ml")+")", 1)
}

func chatThreadLegacyMessageSQL(query string, threaded bool, view chatThreadViewer) string {
	if !threaded {
		return query
	}
	query = strings.Replace(query, "rm.is_deleted=0", "rm.is_deleted=0 AND rm.group_id=m.group_id"+view.quote("rm"), 1)
	query = strings.Replace(query, "  FROM n_chat_messages m", `,m.thread_root_id,
 CASE WHEN m.thread_root_id IS NULL THEN (SELECT COUNT(*) FROM n_chat_messages cr
 JOIN v_user_profile_public ca ON ca.user_id=cr.author_id
 WHERE cr.thread_root_id=m.message_id AND cr.channel_id=m.channel_id AND cr.group_id=m.group_id
 AND cr.is_deleted=0 AND `+view.eligible("cr")+`) ELSE 0 END AS thread_reply_count
  FROM n_chat_messages m`, 1)
	return query + view.guard("m")
}
