// 本文件实现聊天频道 AI 摘要在 Oracle 只读事务中的授权范围核查、消息证据采集与交付前一致性复核。
// 核心机制：所有读取均复用统一授权可见 CTE（chatThreadVisibleSQL）并在只读事务中执行，
// 对每条消息正文计算 SHA-256 完整内容指纹并安全截断为推理前缀，交付复核时比对群组、私密状态、入群时间、游标边界与全部消息快照，
// 防止推理窗口期内权限撤销或消息编辑/删除导致越权摘要输出。
package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// 频道摘要使用的 Oracle 投影与排序 SQL 片段，复用频道读权限作用域与线程统一 UTC 时间格式。
const channelDigestAudienceSQL = `SELECT c.group_id,c.is_private,
TO_CHAR(gm.joined_at,'` + chatThreadOracleTimestamp + `') ` + chatChannelReadScopeSQL

const channelDigestTimeSQL = `TO_CHAR(m.thread_utc,'` + chatThreadOracleTimestamp + `')`
const channelDigestProjectionSQL = `SELECT m.message_id,m.thread_root_id,` + channelDigestTimeSQL +
	` AS created_utc,TO_CHAR(m.updated_at,'` + chatThreadOracleTimestamp +
	`'),TO_CHAR(m.edited_at,'` + chatThreadOracleTimestamp + `'),m.content FROM visible m`
const channelDigestOrderSQL = ` ORDER BY created_utc DESC,message_id DESC`

// channelDigestRequest 封装频道摘要采样参数：最多采样条数与可选的历史边界消息 ID。
type channelDigestRequest struct {
	limit  int
	before int64
}

// channelDigestDependency 记录单条参与摘要的消息依赖快照（含内容 SHA-256 指纹、截断前缀与各类时间戳）。
type channelDigestDependency struct {
	summaryDependency
	root      sql.NullInt64
	createdAt string
	updatedAt string
	editedAt  sql.NullString
}

// channelDigestEvidence 保存单次只读快照内的频道权限元数据、游标时间边界及可见消息依赖列表。
type channelDigestEvidence struct {
	group    int64
	private  int
	joinedAt string
	beforeAt string
	messages []channelDigestDependency
}

// channelDigestStore 扩展会话验证能力并提供频道摘要证据采集/复核的仓库契约。
type channelDigestStore interface {
	translationSessionStore
	readChannelDigestEvidence(context.Context, auth.Claims, int64, channelDigestRequest, chatThreadConfig, summaryApproval, func() error, *channelDigestEvidence) (channelDigestEvidence, error)
}

// readChannelDigestEvidence 在 Oracle 只读事务中校验会话活性、频道访问权限与审批群组白名单，
// 并按 prior 是否为空分别执行首次证据采样（prior==nil）或交付前完整性复核（prior!=nil）。
func (s OracleSessions) readChannelDigestEvidence(ctx context.Context, claims auth.Claims, channel int64, query channelDigestRequest, cfg chatThreadConfig, approval summaryApproval, checkApproval func() error, prior *channelDigestEvidence) (channelDigestEvidence, error) {
	var evidence channelDigestEvidence
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return evidence, err
	}
	defer tx.Rollback()
	// 1. 在同一只读事务快照内复检访问会话仍然有效，避免使用已撤销会话读取消息。
	var active int
	err = tx.QueryRowContext(ctx, "SELECT 1 FROM n_auth_sessions WHERE "+currentAccessSessionSQL,
		sql.Named("user_id", claims.UserID), sql.Named("session_id", claims.SessionID), sql.Named("access_jti", claims.JTI)).Scan(&active)
	if errors.Is(err, sql.ErrNoRows) {
		return evidence, errTranslationSession
	}
	if err != nil || active != 1 {
		return evidence, errTranslationUnavailable
	}
	// 2. 校验用户对目标频道的读取权限，并确认所属群组在审批配置允许的 GroupIDs 白名单内。
	channelBind := sql.Named("channel_id", channel)
	err = tx.QueryRowContext(ctx, channelDigestAudienceSQL, sql.Named("user_id", claims.UserID), channelBind).
		Scan(&evidence.group, &evidence.private, &evidence.joinedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return evidence, errSummaryMissing
	}
	if err != nil || !validChatReadCursorTime(evidence.joinedAt) || readyChatThread(ctx, tx, cfg) != nil ||
		approval.Purpose != channelDigestOperation || !slices.Contains(approval.GroupIDs, evidence.group) {
		return evidence, errTranslationUnavailable
	}
	// 在真正接触任何消息正文前重新校验审批配置，防止连接等待期间审批已被撤销。
	// The connection and authorization reads can wait independently of the
	// HTTP handler. Obtain fresh approval before reading a message body.
	if err := checkApproval(); err != nil {
		return evidence, err
	}

	// 3. 若指定了 before_message_id 游标，在授权可见视图内解析其精确 UTC 时间戳用于后续范围过滤。
	binds := []any{channelBind, sql.Named("group_id", evidence.group), sql.Named("viewer_id", claims.UserID),
		sql.Named("joined_at", evidence.joinedAt), sql.Named("message_offset", cfg.messageOffset),
		sql.Named("membership_offset", cfg.membershipOffset)}
	if query.before != 0 {
		err := tx.QueryRowContext(ctx, "SELECT * FROM ("+chatThreadVisibleSQL+"SELECT "+channelDigestTimeSQL+
			" FROM visible m WHERE m.message_id=:boundary_id)", append(binds, sql.Named("boundary_id", query.before))...).
			Scan(&evidence.beforeAt)
		if errors.Is(err, sql.ErrNoRows) {
			return evidence, errSummaryMissing
		}
		if err != nil || !validChatReadCursorTime(evidence.beforeAt) {
			return evidence, errTranslationUnavailable
		}
	}
	// 4. 根据 prior 是否传入分流至交付复核或初始采样路径。
	if prior != nil {
		if evidence.group != prior.group {
			return evidence, errSummaryMissing
		}
		err = verifyChannelDigestMessages(ctx, tx, binds, evidence, *prior)
	} else {
		evidence.messages, err = selectChannelDigestMessages(ctx, tx, binds, evidence.beforeAt, query)
	}
	if err != nil {
		return evidence, err
	}
	if err := tx.Commit(); err != nil {
		return evidence, err
	}
	return evidence, nil
}

// selectChannelDigestMessages 在授权可见 CTE 中按 (thread_utc, message_id) 倒序截取最新 limit 条消息，
// 并剔除纯空白正文的消息。
func selectChannelDigestMessages(ctx context.Context, tx *sql.Tx, binds []any, beforeAt string, query channelDigestRequest) ([]channelDigestDependency, error) {
	scope := ""
	if query.before != 0 {
		// 使用 TIMESTAMP(6) 主键时间与严格小于 before_id 的次键构成排他游标边界，避免同微秒消息重复或遗漏。
		// Do the comparison on TIMESTAMP(6), using the boundary resolved from
		// the same authorized CTE. ID is the exclusive secondary key.
		boundaryTime := "TO_TIMESTAMP(:before_at,'" + chatThreadOracleTimestamp + "')"
		scope = " WHERE (m.thread_utc < " + boundaryTime + " OR (m.thread_utc=" + boundaryTime + " AND m.message_id<:before_id))"
		binds = append(binds, sql.Named("before_at", beforeAt), sql.Named("before_id", query.before))
	}
	statement := "SELECT * FROM (" + chatThreadVisibleSQL + channelDigestProjectionSQL + scope +
		" ORDER BY m.thread_utc DESC,m.message_id DESC FETCH FIRST :sample_count ROWS ONLY)" + channelDigestOrderSQL
	rows, err := readChannelDigestMessages(ctx, tx, statement, append(binds, sql.Named("sample_count", query.limit)))
	if err != nil {
		return nil, err
	}
	return slices.DeleteFunc(rows, func(row channelDigestDependency) bool {
		return strings.TrimFunc(row.prefix, jsTrimSpace) == ""
	}), nil
}

// verifyChannelDigestMessages 在交付前按原采样 ID 列表重新读取授权视图并逐项比对，
// 只要有消息不可见即报 errSummaryMissing，任何消息内容/时间戳或频道私密性/入群时间/游标边界变动则报 errSummaryChanged。
func verifyChannelDigestMessages(ctx context.Context, tx *sql.Tx, binds []any, current, prior channelDigestEvidence) error {
	if len(prior.messages) > 0 {
		placeholders := make([]string, 0, len(prior.messages))
		for i, message := range prior.messages {
			name := "digest_id" + strconv.Itoa(i)
			placeholders = append(placeholders, ":"+name)
			binds = append(binds, sql.Named(name, message.source.ID))
		}
		statement := "SELECT * FROM (" + chatThreadVisibleSQL + channelDigestProjectionSQL +
			" WHERE m.message_id IN (" + strings.Join(placeholders, ",") + "))" + channelDigestOrderSQL
		rechecked, err := readChannelDigestMessages(ctx, tx, statement, binds)
		if err != nil {
			return err
		}
		if len(rechecked) != len(prior.messages) {
			return errSummaryMissing
		}
		if !slices.Equal(rechecked, prior.messages) {
			return errSummaryChanged
		}
	}
	if current.private != prior.private ||
		current.joinedAt != prior.joinedAt || current.beforeAt != prior.beforeAt {
		return errSummaryChanged
	}
	return nil
}

// readChannelDigestMessages 扫描消息行并强制实施数量（<=50）、单条（<=64KB）及总正文预算（<=512KB）限制；
// 对完整正文计算 SHA-256 指纹供后续防篡改复核，同时按 UTF-8 字符边界安全截断前 1024 字节作为摘要输入前缀。
func readChannelDigestMessages(ctx context.Context, tx *sql.Tx, statement string, binds []any) ([]channelDigestDependency, error) {
	rows, err := tx.QueryContext(ctx, statement, binds...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []channelDigestDependency
	budget := 524288
	for rows.Next() {
		var row channelDigestDependency
		var content sql.NullString
		if err := rows.Scan(&row.source.ID, &row.root, &row.createdAt, &row.updatedAt, &row.editedAt, &content); err != nil {
			return nil, err
		}
		text := content.String // n_chat_messages.content is VARCHAR2(4000), read one complete row at a time.
		budget -= len(text)
		if len(result) >= 50 || row.source.ID < 1 || row.source.ID > summaryMaxID || !validChatReadCursorTime(row.createdAt) ||
			!validChatReadCursorTime(row.updatedAt) || row.editedAt.Valid && !validChatReadCursorTime(row.editedAt.String) ||
			len(text) > 65536 || budget < 0 || !utf8.ValidString(text) {
			return nil, errTranslationUnavailable
		}
		row.source.Kind = "channel_message"
		row.version = sha256.Sum256([]byte(text))
		// 截断至最多 1024 字节，并回退到合法的 UTF-8 字符起始字节避免产生乱码切片。
		end := min(len(text), 1024)
		for end < len(text) && !utf8.RuneStart(text[end]) {
			end--
		}
		row.prefix = text[:end]
		result = append(result, row)
	}
	return result, rows.Err()
}
