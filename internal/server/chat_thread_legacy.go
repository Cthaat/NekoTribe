// 文件职责：负责检测 Oracle 聊天消息表是否已迁移 THREAD_ROOT_ID 话题列，并将既有（legacy）频道、
// 历史消息、加锁查询与删除摘要 SQL 改写为话题感知形式。
// 核心流程：通过数据字典校验表结构与迁移台账状态 -> 对旧查询注入观察者可见性守卫、根消息存活校验、
// 话题回复计数子查询及最新消息回退计算。
// 关键不变量：即便关闭新话题写入开关，只要数据库中已存在 THREAD_ROOT_ID，旧读写路径也必须识别存量话题回复并按可见性过滤；
// 遇到半迁移或 schema 异常时一律 fail-closed 返回 errChatThreadUnavailable。
package server

import (
	"context"
	"database/sql"
	"strings"
)

// chatThreadQueryer 抽象可用于执行单行数据字典查询的数据库连接或事务句柄。
type chatThreadQueryer interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

// chatThreadLegacySchemaSQL 检查当前 schema 下非临时表 N_CHAT_MESSAGES 的 THREAD_ROOT_ID 列定义：
// 返回 1 表示列存在且精确为 NUMBER(19,0) NULL 非隐藏非虚拟列；0 表示未迁移且无迁移表；
// 2 表示列缺失但存在 N_SCHEMA_MIGRATIONS 需进一步核查台账；-1 表示异常/半迁移状态（fail-closed）。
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

// chatThreadLegacyLedgerSQL 检查迁移台账中是否已记录 b22-chat-thread-* 步骤，用于发现“已记账但缺列”的异常库。
const chatThreadLegacyLedgerSQL = `SELECT COUNT(*) FROM n_schema_migrations WHERE step_id LIKE 'b22-chat-thread-%'`

// chatThreadColumn 判定当前数据库是否处于话题列模式：
// 返回 (true, nil) 表示已就绪；(false, nil) 表示纯旧表结构；其余一切异常或半迁移状态返回 errChatThreadUnavailable。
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
		// 仅当迁移台账中没有任何 b22-chat-thread 记录时才确认为未迁移旧库，否则按不一致 fail-closed。
		var recorded int
		if q.QueryRowContext(ctx, chatThreadLegacyLedgerSQL).Scan(&recorded) == nil && recorded == 0 {
			return false, nil
		}
	}
	return false, errChatThreadUnavailable
}

// chatThreadRootGuard 生成结构级根消息存活条件：消息本身为顶层消息，或其指向的同频道同群组顶层根消息未删除。
// 注意 alias 仅允许来自仓储层固定常量，不接受外部用户输入。
// The alias is supplied only by fixed repository queries. The same structural
// rule applies to an item, its quoted target, its summary and its delivery.
func chatThreadRootGuard(alias string) string {
	return ` AND (` + alias + `.thread_root_id IS NULL OR EXISTS (
 SELECT 1 FROM n_chat_messages tr WHERE tr.message_id=` + alias + `.thread_root_id
 AND tr.channel_id=` + alias + `.channel_id AND tr.group_id=` + alias + `.group_id
 AND tr.is_deleted=0 AND tr.thread_root_id IS NULL))`
}

// chatThreadLegacyLockSQL 为普通消息行锁查询（如回复校验、编辑/删除/置顶锁行）附加别名与观察者可见性守卫。
func chatThreadLegacyLockSQL(query string, view chatThreadViewer) string {
	query = strings.Replace(query, "FROM n_chat_messages", "FROM n_chat_messages m", 1)
	return strings.Replace(query, " FOR UPDATE", view.guard("m")+" FOR UPDATE", 1)
}

// chatThreadLegacyChannelSQL 在存在话题列时改写频道列表/单频道查询：
// 1) 为未读计数子查询注入 view.guard("m")；
// 2) 将静态 last_message_id 关联改为按当前观察者可见性动态计算的最新消息，防止频道列表泄露不可见话题回复预览。
func chatThreadLegacyChannelSQL(query string, threaded bool, view chatThreadViewer) string {
	if !threaded {
		return query
	}
	query = strings.Replace(query, "m.is_deleted=0", "m.is_deleted=0"+view.guard("m"), 1)
	return strings.Replace(query, "lm.message_id=c.last_message_id", `lm.message_id=(
 SELECT MAX(ml.message_id) FROM n_chat_messages ml
 WHERE ml.channel_id=c.channel_id AND ml.group_id=c.group_id AND ml.is_deleted=0`+view.guard("ml")+")", 1)
}

// chatThreadLegacyMessageSQL 在存在话题列时改写历史消息与单消息查询：
// 1) 为引用目标 rm 施加同群校验与 view.quote("rm") 防止引用泄漏；
// 2) 追加 thread_root_id 与按观察者可见性统计的 thread_reply_count 投影列；
// 3) 在主 WHERE 尾部追加 view.guard("m") 过滤主消息集。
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
