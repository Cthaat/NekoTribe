// ai_post_summary_repository.go 负责帖子摘要生成前的源内容证据读取与一致性校验。
// 在只读事务内依次验证访问会话、帖子及评论的可见性 ACL，按受控字节预算分片读取 Oracle CLOB，
// 并计算全文 SHA-256 摘要，以支撑模型推理前的证据加载与推理后的 TOCTOU 变更复核。
package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	oracleErrors "github.com/oracle/go-oracledb/v26/oracle/errors"
)

// summaryMaxID 限制合法帖子/评论主键上界，防止异常大 ID 流入数据库查询。
const summaryMaxID int64 = 999999999999999

// 帖子摘要源内容缺失或发生并发变更时返回的哨兵错误。
var (
	errSummaryMissing = errors.New("post summary source unavailable to viewer")
	errSummaryChanged = errors.New("post summary source changed")
)

// summaryRootSQL 查询普通帖子的可见性与正文长度，等价实现普通帖子的 ACL 规则：
// 要求作者处于激活状态、帖子未删除且存在统计行；查看者需为作者本人，
// 或与作者不存在双向拉黑且满足 public / active followers / mentioned 可见性条件。
// Equivalent ordinary-post ACL without invoking the legacy exception-swallowing functions.
const summaryRootSQL = `SELECT p.visibility,NVL(DBMS_LOB.GETLENGTH(p.content),0)
FROM n_posts p JOIN n_users a ON a.user_id=p.author_id AND a.is_active=1 AND a.status='active'
WHERE p.post_id=:post_id AND p.is_deleted=0 AND p.post_type='post'
AND EXISTS (SELECT 1 FROM n_post_stats ps WHERE ps.post_id=p.post_id)
AND (p.author_id=:viewer_id OR (
  NOT EXISTS (SELECT 1 FROM n_user_blocks b WHERE (b.user_id=:viewer_id AND b.target_user_id=p.author_id)
     OR (b.target_user_id=:viewer_id AND b.user_id=p.author_id))
  AND (p.visibility='public'
    OR (p.visibility='followers' AND EXISTS (SELECT 1 FROM n_user_follows f
      WHERE f.follower_id=:viewer_id AND f.following_id=p.author_id AND f.status='active'))
    OR (p.visibility='mentioned' AND EXISTS (SELECT 1 FROM n_post_mentions m
      WHERE m.post_id=p.post_id AND m.mentioned_user_id=:viewer_id)))))`

// summaryCommentSQL 查询指定帖子下对当前查看者可见的未删除评论及正文长度，
// 过滤已注销作者、缺失统计行以及与查看者存在双向拉黑关系的评论。
const summaryCommentSQL = `SELECT c.comment_id,DBMS_LOB.GETLENGTH(c.content)
FROM n_comments c JOIN n_users a ON a.user_id=c.user_id AND a.is_active=1 AND a.status='active'
WHERE c.post_id=:post_id AND c.is_deleted=0 AND EXISTS (SELECT 1 FROM n_comment_stats cs WHERE cs.comment_id=c.comment_id)
AND NOT EXISTS (SELECT 1 FROM n_user_blocks b WHERE (b.user_id=:viewer_id AND b.target_user_id=c.user_id)
  OR (b.target_user_id=:viewer_id AND b.user_id=c.user_id))`

// summarySource 标识参与摘要生成的单个源对象（帖子或评论及其主键）。
type summarySource struct {
	Kind string `json:"kind"`
	ID   int64  `json:"id"`
}

// summaryDependency 记录单个源对象的身份、全文 SHA-256 版本摘要以及送入模型的截断前缀。
type summaryDependency struct {
	source  summarySource
	version [sha256.Size]byte
	prefix  string
}

// summaryEvidence 聚合一次摘要请求的可见性快照、主帖依赖与已选评论依赖列表。
type summaryEvidence struct {
	visibility string
	root       summaryDependency
	comments   []summaryDependency
}

// postSummaryStore 抽象帖子摘要流程所需的会话校验与源证据读取存储能力。
type postSummaryStore interface {
	translationSessionStore
	readSummaryEvidence(context.Context, auth.Claims, int64, bool, summaryApproval, *summaryEvidence) (summaryEvidence, error)
}

// readSummaryEvidence 在单个只读事务内读取或复核帖子摘要所需的完整证据快照。
// 当 prior 为 nil 时执行首次加载（按需拉取最新 20 条评论）；当 prior 非 nil 时
// 校验主帖可见性、主帖全文及所有先前依赖评论是否仍可见且未被修改。
func (s OracleSessions) readSummaryEvidence(ctx context.Context, claims auth.Claims, id int64, comments bool, approval summaryApproval, prior *summaryEvidence) (summaryEvidence, error) {
	// 使用只读事务保证会话校验、主帖与评论读取处于同一一致性视图下。
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return summaryEvidence{}, err
	}
	defer tx.Rollback()
	// 确认当前访问令牌对应的登录会话仍处于有效激活状态。
	var active int
	err = tx.QueryRowContext(ctx, "SELECT 1 FROM n_auth_sessions WHERE "+currentAccessSessionSQL,
		sql.Named("user_id", claims.UserID), sql.Named("session_id", claims.SessionID), sql.Named("access_jti", claims.JTI)).Scan(&active)
	if errors.Is(err, sql.ErrNoRows) {
		return summaryEvidence{}, errTranslationSession
	}
	if err != nil || active != 1 {
		return summaryEvidence{}, errTranslationUnavailable
	}
	// 校验查看者对目标主帖的 ACL 权限，并检查摘要审批策略是否允许该可见性级别。
	post, viewer := sql.Named("post_id", id), sql.Named("viewer_id", claims.UserID)
	var evidence summaryEvidence
	var length int
	err = tx.QueryRowContext(ctx, summaryRootSQL, post, viewer).Scan(&evidence.visibility, &length)
	if errors.Is(err, sql.ErrNoRows) {
		return summaryEvidence{}, errSummaryMissing
	}
	if err != nil {
		return summaryEvidence{}, err
	}
	if !approval.allows(evidence.visibility) {
		return summaryEvidence{}, errTranslationUnavailable
	}
	// 单次请求总文本读取预算上限为 512 KiB，在主帖与所有评论之间共享。
	budget := 524288
	evidence.root, err = readSummaryLOB(ctx, tx, summarySource{"post", id}, id, length, &budget)
	if err != nil {
		return summaryEvidence{}, err
	}
	// 根据是否存在历史快照，分流为变更复核或首次评论加载。
	if prior != nil {
		err = verifySummaryDependencies(ctx, tx, id, viewer, &budget, evidence, *prior)
	} else if comments {
		evidence.comments, err = loadSummaryComments(ctx, tx, id, viewer, &budget)
	}
	if err != nil {
		return summaryEvidence{}, err
	}
	if err := tx.Commit(); err != nil {
		return summaryEvidence{}, err
	}
	return evidence, nil
}

// loadSummaryComments 按时间倒序加载最多 20 条对查看者可见的评论正文，
// 并剔除按 JS 空白规则修剪后为空的评论项。
func loadSummaryComments(ctx context.Context, tx *sql.Tx, post int64, viewer sql.NamedArg, budget *int) ([]summaryDependency, error) {
	rows, err := tx.QueryContext(ctx, summaryCommentSQL+" ORDER BY c.created_at DESC,c.comment_id DESC FETCH FIRST 20 ROWS ONLY", sql.Named("post_id", post), viewer)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	type candidate struct {
		id     int64
		length int
	}
	var candidates []candidate
	for rows.Next() {
		var item candidate
		if err := rows.Scan(&item.id, &item.length); err != nil {
			return nil, err
		}
		candidates = append(candidates, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	// 在同一事务上发起后续分片 LOB 查询前显式关闭游标，避免连接复用冲突。
	if err := rows.Close(); err != nil {
		return nil, err
	}
	var used []summaryDependency
	for _, item := range candidates {
		row, err := readSummaryLOB(ctx, tx, summarySource{"comment", item.id}, post, item.length, budget)
		if err != nil {
			return nil, err
		}
		if strings.TrimFunc(row.prefix, jsTrimSpace) != "" {
			used = append(used, row)
		}
	}
	return used, nil
}

// verifySummaryDependencies 对比当前快照与推理前快照，确认主帖及所有参与摘要的评论
// 均未丢失访问权限（errSummaryMissing）且内容与可见性未发生变更（errSummaryChanged）。
func verifySummaryDependencies(ctx context.Context, tx *sql.Tx, post int64, viewer sql.NamedArg, budget *int, evidence, prior summaryEvidence) error {
	changed := evidence.visibility != prior.visibility || evidence.root != prior.root
	for _, sent := range prior.comments {
		var id int64
		var length int
		err := tx.QueryRowContext(ctx, summaryCommentSQL+" AND c.comment_id=:comment_id", sql.Named("post_id", post), viewer,
			sql.Named("comment_id", sent.source.ID)).Scan(&id, &length)
		if errors.Is(err, sql.ErrNoRows) {
			return errSummaryMissing
		}
		if err != nil {
			return err
		}
		current, err := readSummaryLOB(ctx, tx, summarySource{"comment", id}, post, length, budget)
		if err != nil {
			return err
		}
		changed = changed || current != sent
	}
	if changed {
		return errSummaryChanged
	}
	return nil
}

// readSummaryLOB 分片读取帖子或评论的 CLOB 正文：
// 以最多 800 字符为单位循环调用 DBMS_LOB.SUBSTR，遇到代理项边界错误（ORA-22831）时缩减 1 字符重试；
// 同时按 UTF-16/UCS-2 码元推进偏移量、扣减共享字节预算，对全文计算 SHA-256 哈希，并仅保留限定长度前缀供模型使用。
// Read bounded VARCHAR2 pieces and advance by the UCS-2 units actually returned.
// This keeps the digest over the full UTF-8 text despite a short model prefix.
func readSummaryLOB(ctx context.Context, tx *sql.Tx, source summarySource, post int64, length int, budget *int) (summaryDependency, error) {
	out := summaryDependency{source: source}
	// 校验主键范围、单条内容 64 KiB 上限及剩余共享预算。
	if source.ID < 1 || source.ID > summaryMaxID || length < 0 || length > 65536 || length > *budget {
		return out, errTranslationUnavailable
	}
	const projection = "SELECT DBMS_LOB.SUBSTR(content,:amount,:offset)"
	// 主帖前缀截断上限为 16 KiB，单条评论前缀截断上限为 2 KiB。
	statement, maxPrefix := projection+" FROM n_posts WHERE post_id=:post_id", 16384
	args := []any{sql.Named("post_id", post)}
	if source.Kind == "comment" {
		statement, maxPrefix = projection+" FROM n_comments WHERE comment_id=:comment_id AND post_id=:post_id", 2048
		args = append(args, sql.Named("comment_id", source.ID))
	}
	hash := sha256.New()
	prefix := make([]byte, 0, min(length, maxPrefix))
	prefixFull := false
	total := 0
	for offset := 1; offset <= length; {
		amount := min(800, length-offset+1)
		var text string
		read := func(n int) error {
			return tx.QueryRowContext(ctx, statement, append(args, sql.Named("amount", n), sql.Named("offset", offset))...).Scan(&text)
		}
		err := read(amount)
		// Oracle 截取落在 UTF-16 代理对中间时会抛出 ORA-22831，回退 1 个字符单位重新读取。
		var oracleError oracleErrors.SQLError
		if amount > 1 && errors.As(err, &oracleError) && oracleError.ErrorCode() == "ORA-22831" {
			err = read(amount - 1)
		}
		if err != nil || text == "" || !utf8.ValidString(text) {
			return out, errTranslationUnavailable
		}
		total += len(text)
		if total > 65536 || total > *budget {
			return out, errTranslationUnavailable
		}
		// 统计本分片对应的 UCS-2 码元数（辅助平面字符占 2 个码元），并在未满时按完整 rune 追加前缀。
		units := 0
		for _, cp := range text {
			units++
			if cp > 0xffff {
				units++
			}
			if !prefixFull && len(prefix)+utf8.RuneLen(cp) <= maxPrefix {
				prefix = utf8.AppendRune(prefix, cp)
			} else {
				prefixFull = true
			}
		}
		if offset+units-1 > length {
			return out, errTranslationUnavailable
		}
		offset += units
		_, _ = hash.Write([]byte(text))
	}
	*budget -= total
	copy(out.version[:], hash.Sum(nil))
	out.prefix = string(prefix)
	return out, nil
}
