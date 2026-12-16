// 文件职责：构建与当前观察者绑定的话题可见性 SQL 谓词生成器（chatThreadViewer），
// 供频道列表、未读统计、历史消息、消息变更与 WebSocket 投递统一注入可见性过滤及命名绑定参数。
// 核心逻辑：当入群时间基线与双时间偏移均经验证（proven）时放行符合成员资格、入群时间、公开作者、
// 无双向拉黑及根存活条件的话题消息；未验证时降级为仅暴露不含子回复的普通消息（ordinaryChatRow），以 fail-closed 防越权。
package server

import (
	"context"
	"database/sql"
	"strings"
)

// chatThreadContextKey 用于在请求 context 中传递 chatThreadConfig（含时区偏移与入群基线认证状态）。
type chatThreadContextKey struct{}

// chatThreadViewer 封装当前观察者 ID 与话题配置，用于生成与观察者绑定的 SQL 过滤片段和参数绑定。
type chatThreadViewer struct {
	id  int64
	cfg chatThreadConfig
}

// threadViewer 从 context 中提取话题配置并构造面向 viewer 的可见性谓词生成器。
func threadViewer(ctx context.Context, viewer int64) chatThreadViewer {
	cfg, _ := ctx.Value(chatThreadContextKey{}).(chatThreadConfig)
	return chatThreadViewer{id: viewer, cfg: cfg}
}

// proven 判断当前配置是否已证明可安全按入群时间与 UTC 偏移评估话题可见性。
func (v chatThreadViewer) proven() bool {
	return v.cfg.effectiveJoinVerified && validChatThreadOffset(v.cfg.messageOffset) && validChatThreadOffset(v.cfg.membershipOffset)
}

// binds 按需追加话题可见性占位符（:thread_viewer 及两个时间偏移）；若最终 SQL 未引用它们则原样返回 args，避免 Oracle 绑定多余参数报错。
func (v chatThreadViewer) binds(query string, args ...any) []any {
	if !strings.Contains(query, ":thread_viewer") {
		return args
	}
	return append(args, sql.Named("thread_viewer", v.id), sql.Named("thread_message_offset", v.cfg.messageOffset),
		sql.Named("thread_membership_offset", v.cfg.membershipOffset))
}

// ordinaryChatRow 匹配纯普通消息：既不是话题回复（thread_root_id IS NULL），也不存在任何挂载其下的同频道同群组子回复。
func ordinaryChatRow(a string) string {
	return `(` + a + `.thread_root_id IS NULL AND NOT EXISTS (
 SELECT 1 FROM n_chat_messages ch WHERE ch.thread_root_id=` + a + `.message_id
 AND ch.channel_id=` + a + `.channel_id AND ch.group_id=` + a + `.group_id))`
}

// eligible 生成单条消息对当前观察者的完整话题可见性谓词：
// 若配置未经 proven 验证则返回恒假 "1=0"（fail-closed）；否则核验活跃群与频道、私密权限、
// 消息 UTC 创建时间 >= 观察者入群 UTC 时间、公开作者视图存在及无双向拉黑。
func (v chatThreadViewer) eligible(a string) string {
	if !v.proven() {
		return "1=0"
	}
	return `EXISTS (SELECT 1 FROM n_chat_channels tc
 JOIN n_groups tg ON tg.group_id=tc.group_id AND tg.is_active=1 AND tg.is_deleted=0
 JOIN n_group_members tm ON tm.group_id=tc.group_id AND tm.user_id=:thread_viewer
 JOIN n_users tu ON tu.user_id=tm.user_id AND tu.is_active=1 AND tu.status='active'
 WHERE tc.channel_id=` + a + `.channel_id AND tc.group_id=` + a + `.group_id AND tc.is_deleted=0
 AND tm.status IN ('active','muted') AND (tc.is_private=0 OR tm.role IN ('owner','admin','moderator'))
 AND SYS_EXTRACT_UTC(FROM_TZ(` + a + `.created_at,:thread_message_offset)) >= SYS_EXTRACT_UTC(FROM_TZ(tm.joined_at,:thread_membership_offset))
 AND EXISTS (SELECT 1 FROM v_user_profile_public pa WHERE pa.user_id=` + a + `.author_id)
 AND NOT EXISTS (SELECT 1 FROM n_user_blocks tb
 WHERE (tb.user_id=:thread_viewer AND tb.target_user_id=` + a + `.author_id)
 OR (tb.target_user_id=:thread_viewer AND tb.user_id=` + a + `.author_id)))`
}

// withRoot 要求消息自身满足 eligible，且若其为话题子回复，则所指向的同频道同群组未删除根消息也必须满足 eligible。
func (v chatThreadViewer) withRoot(a string) string {
	return v.eligible(a) + ` AND (` + a + `.thread_root_id IS NULL OR EXISTS (
 SELECT 1 FROM n_chat_messages vr WHERE vr.message_id=` + a + `.thread_root_id
 AND vr.channel_id=` + a + `.channel_id AND vr.group_id=` + a + `.group_id AND vr.is_deleted=0
 AND vr.thread_root_id IS NULL AND ` + v.eligible("vr") + `))`
}

// guard 生成主查询可见性守卫：始终放行普通消息（保证兼容旧路径），当配置已 proven 时额外放行满足 withRoot 的话题消息，
// 未 proven 时自动隐藏所有涉话题行以防越权。
func (v chatThreadViewer) guard(a string) string {
	if !v.proven() {
		return " AND " + ordinaryChatRow(a)
	}
	return " AND (" + ordinaryChatRow(a) + " OR (" + v.withRoot(a) + "))"
}

// quote 生成被引用消息（reply_to）的可见性守卫：配置已 proven 时一律要求满足 withRoot（阻止通过引用摘要窥探被屏蔽/入群前消息），
// 未 proven 时退回仅允许引用普通消息。
func (v chatThreadViewer) quote(a string) string {
	if !v.proven() {
		return " AND " + ordinaryChatRow(a)
	}
	return " AND (" + v.withRoot(a) + ")"
}
