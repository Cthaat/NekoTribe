// 本文件实现当前登录用户的账号处置/处罚告知记录查询、状态更新与申诉提交接口
// （GET /api/v2/users/me/account-statements、PATCH .../{id}、POST .../{id}/appeals）。
// SQL 模板、申诉正文长度上限及允许的状态动作映射由嵌入契约 AccountStatementsContract 驱动；
// 状态修改与申诉写入均在 Oracle 事务中执行行级锁定与幂等冲突检测。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// statementContractSpec 定义账号处置记录模块契约的结构，包含申诉字节上限、动作到状态映射表与 SQL 集合。
type statementContractSpec struct {
	MaxAppealBytes int
	Actions        map[string]string
	SQL            map[string]string
}

// statementContract 在包初始化时解码嵌入的账号处置契约配置，失败则立即 panic 阻止带病启动。
var statementContract = func() statementContractSpec {
	var spec statementContractSpec
	if json.Unmarshal(contracts.AccountStatementsContract, &spec) != nil {
		panic("invalid account statement contract")
	}
	return spec
}()

// 账号处置业务哨兵错误：分别映射 HTTP 404（处置记录不存在）与 409（已有内容不同的待处理申诉）。
var errStatementMissing = errors.New("account statement missing")
var errAppealPending = errors.New("appeal pending")

// accountStatement 表示返回给客户端的单条账号处置告知记录。
type accountStatement struct {
	ID         int64  `json:"statement_id"`
	Type       string `json:"type"`
	Title      string `json:"title"`
	Message    string `json:"message"`
	PolicyCode string `json:"policy_code"`
	Status     string `json:"status"`
	CreatedAt  string `json:"created_at"`
	UpdatedAt  string `json:"updated_at"`
}

// statementStatus 表示状态变更（如已读/确认）后的处置记录最新状态快照。
type statementStatus struct {
	ID        int64  `json:"statement_id"`
	Status    string `json:"status"`
	UpdatedAt string `json:"updated_at"`
}

// statementAppeal 表示申诉提交成功或幂等命中后返回的处置状态与申诉记录信息。
type statementAppeal struct {
	ID           int64  `json:"statement_id"`
	Status       string `json:"status"`
	AppealID     int64  `json:"appeal_id"`
	AppealStatus string `json:"appeal_status"`
}

// accountStatementStore 抽象账号处置记录列表查询、状态变更与申诉提交的持久层操作。
type accountStatementStore interface {
	ListAccountStatements(context.Context, int64, string, string, SessionPage) ([]accountStatement, int64, error)
	SetAccountStatementStatus(context.Context, int64, int64, string) (statementStatus, error)
	SubmitAccountAppeal(context.Context, int64, int64, string) (statementAppeal, error)
}

// ListAccountStatements 按状态和类型分页查询用户的账号处置记录，返回当前页列表与符合条件的总数。
func (s OracleSessions) ListAccountStatements(ctx context.Context, user int64, status, kind string, page SessionPage) ([]accountStatement, int64, error) {
	rows, err := s.DB.QueryContext(ctx, statementContract.SQL["list"], sql.Named("user_id", user),
		sql.Named("status", nullablePostString(status)), sql.Named("statement_type", nullablePostString(kind)),
		sql.Named("start_row", page.Start), sql.Named("end_row", page.End))
	if err != nil {
		return nil, 0, errSessionStore
	}
	defer rows.Close()
	list := []accountStatement{}
	var total int64
	for rows.Next() {
		var item accountStatement
		var kind, title, message, policy, status, created, updated sql.NullString
		if err := rows.Scan(&item.ID, &kind, &title, &message, &policy, &status, &created, &updated, &total); err != nil {
			return nil, 0, errSessionStore
		}
		// 仅追加有效主键行，跳过分页外连接可能产生的空占位行（但仍保留其携带的 total 统计值）。
		if item.ID > 0 {
			item.Type, item.Title, item.Message, item.PolicyCode = kind.String, title.String, message.String, policy.String
			item.Status, item.CreatedAt, item.UpdatedAt = status.String, created.String, updated.String
			list = append(list, item)
		}
	}
	if rows.Err() != nil {
		return nil, 0, errSessionStore
	}
	return list, total, nil
}

// statementTransaction 提供通用 Oracle 写事务封装：执行失败时显式回滚，且不吞掉回滚或提交阶段异常。
func statementTransaction[T any](ctx context.Context, db *sql.DB, write func(*sql.Tx) (T, error)) (T, error) {
	var zero T
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return zero, errSessionStore
	}
	result, err := write(tx)
	if err != nil {
		if tx.Rollback() != nil {
			return zero, errSessionStore
		}
		return zero, err
	}
	if tx.Commit() != nil {
		return zero, errSessionStore
	}
	return result, nil
}

// writeStatementStatus 在现有事务中按 (user_id, statement_id) 归属条件更新处置状态；影响 0 行时返回 errStatementMissing。
func writeStatementStatus(ctx context.Context, tx *sql.Tx, user, id int64, status string) error {
	result, err := tx.ExecContext(ctx, statementContract.SQL["update"], sql.Named("user_id", user), sql.Named("statement_id", id), sql.Named("status", status))
	if err != nil {
		return errSessionStore
	}
	count, err := result.RowsAffected()
	if err != nil || (count != 0 && count != 1) {
		return errSessionStore
	}
	if count == 0 {
		return errStatementMissing
	}
	return nil
}

// SetAccountStatementStatus 在单事务内更新处置状态并回读数据库服务端生成的 updated_at 时间戳。
func (s OracleSessions) SetAccountStatementStatus(ctx context.Context, user, id int64, status string) (statementStatus, error) {
	return statementTransaction(ctx, s.DB, func(tx *sql.Tx) (statementStatus, error) {
		if err := writeStatementStatus(ctx, tx, user, id, status); err != nil {
			return statementStatus{}, err
		}
		var scoped statementStatus
		err := tx.QueryRowContext(ctx, statementContract.SQL["readStatus"], sql.Named("user_id", user), sql.Named("statement_id", id)).
			Scan(&scoped.ID, &scoped.Status, &scoped.UpdatedAt)
		if err != nil || scoped.ID != id {
			return statementStatus{}, errSessionStore
		}
		return scoped, nil
	})
}

// SubmitAccountAppeal 在事务行锁保护下提交处置申诉：
// 若已存在同内容的 pending 申诉则幂等返回原记录；若存在不同内容的 pending 申诉则返回 errAppealPending；
// 否则分配新申诉 ID、插入申诉记录并同步将处置记录状态更新为 appealed。
func (s OracleSessions) SubmitAccountAppeal(ctx context.Context, user, id int64, message string) (statementAppeal, error) {
	return statementTransaction(ctx, s.DB, func(tx *sql.Tx) (statementAppeal, error) {
		actor, target := sql.Named("user_id", user), sql.Named("statement_id", id)
		result := statementAppeal{ID: id, AppealStatus: "pending"}
		// 1. 行级锁定目标处置记录并确认其归属当前用户。
		err := tx.QueryRowContext(ctx, statementContract.SQL["lock"], actor, target).Scan(&result.Status)
		if errors.Is(err, sql.ErrNoRows) {
			return statementAppeal{}, errStatementMissing
		}
		if err != nil {
			return statementAppeal{}, errSessionStore
		}
		// 2. 检查是否已有待处理申诉：完全相同内容按幂等重试成功返回，不同内容报 409 冲突。
		var existing string
		err = tx.QueryRowContext(ctx, statementContract.SQL["pending"], actor, target).Scan(&result.AppealID, &existing)
		if err == nil {
			if existing != message {
				return statementAppeal{}, errAppealPending
			}
			return result, nil
		}
		// 3. 获取新申诉主键并校验位于 JS 安全正整数范围内，随后写入申诉并流转处置状态为 appealed。
		if !errors.Is(err, sql.ErrNoRows) || tx.QueryRowContext(ctx, statementContract.SQL["next"]).Scan(&result.AppealID) != nil ||
			result.AppealID <= 0 || result.AppealID > 9007199254740991 {
			return statementAppeal{}, errSessionStore
		}
		applied, err := tx.ExecContext(ctx, statementContract.SQL["insert"], actor, target,
			sql.Named("appeal_id", result.AppealID), sql.Named("appeal_message", message))
		if err != nil {
			return statementAppeal{}, errSessionStore
		}
		if count, err := applied.RowsAffected(); err != nil || count != 1 {
			return statementAppeal{}, errSessionStore
		}
		result.Status = "appealed"
		if err := writeStatementStatus(ctx, tx, user, id, result.Status); err != nil {
			return statementAppeal{}, err
		}
		return result, nil
	})
}

// handleAccountStatements 分发账号处置记录的列表查询、状态变更（PATCH）与申诉提交（POST /appeals）路由。
func handleAccountStatements(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository) bool {
	const base = "/api/v2/users/me/account-statements"
	path := r.URL.EscapedPath()
	// 分支一：分页查询当前用户的处置记录列表，过滤值 "all" 归一化为空字符串（不限条件）。
	if path == base && r.Method == http.MethodGet {
		user, ok := interactionActor(w, r, codec, repository)
		if ok {
			store, available := repository.(accountStatementStore)
			if !available {
				writeStatementResult(w, nil, errSessionStore)
				return true
			}
			query := parseSessionQuery(r.URL.RawQuery)
			filter := func(key string) string {
				value := listQueryString(query, key, "")
				if value == "all" {
					return ""
				}
				return value
			}
			page := sessionPagination(query)
			list, total, err := store.ListAccountStatements(r.Context(), user, filter("status"), filter("type"), page)
			if err != nil {
				writeStatementResult(w, nil, err)
			} else {
				writeRelationshipPage(w, list, total, page)
			}
		}
		return true
	}
	// 分支二：解析单条处置记录 ID，区分状态流转 PATCH 与申诉提交 POST /appeals。
	raw, scoped := strings.CutPrefix(path, base+"/")
	id, action, nested := strings.Cut(raw, "/")
	patch := scoped && !nested && r.Method == http.MethodPatch
	appeal := scoped && nested && action == "appeals" && r.Method == http.MethodPost
	if id == "" || !patch && !appeal {
		return false
	}
	user, target, ok := interactionIdentity(w, r, codec, repository, id)
	if !ok {
		return true
	}
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return true
	}
	store, ok := repository.(accountStatementStore)
	if !ok {
		writeStatementResult(w, nil, errSessionStore)
		return true
	}
	if patch {
		key, _ := body["action"].(string)
		status := statementContract.Actions[strings.TrimFunc(key, jsTrimSpace)]
		if status == "" {
			respond(w, 400, 40001, "action 参数错误", nil)
			return true
		}
		data, err := store.SetAccountStatementStatus(r.Context(), user, target, status)
		writeStatementResult(w, data, err)
		return true
	}
	// 校验申诉正文非空、不超过契约字节上限且不包含 NUL 控制字符。
	message, _ := body["appeal_message"].(string)
	message = strings.TrimFunc(message, jsTrimSpace)
	if message == "" {
		respond(w, 400, 40001, "appeal_message 不能为空", nil)
	} else if len(message) > statementContract.MaxAppealBytes || strings.ContainsRune(message, 0) {
		respond(w, 400, 40001, "appeal_message 参数错误", nil)
	} else {
		data, err := store.SubmitAccountAppeal(r.Context(), user, target, message)
		writeStatementResult(w, data, err)
	}
	return true
}

// writeStatementResult 将账号处置持久层哨兵错误统一映射为对应的 HTTP 状态码与业务码。
func writeStatementResult(w http.ResponseWriter, data any, err error) {
	switch {
	case errors.Is(err, errStatementMissing):
		respond(w, 404, 40401, "处置记录不存在", nil)
	case errors.Is(err, errAppealPending):
		respond(w, 409, 40901, "已有待处理申诉", nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		respond(w, 200, 200, "success", data)
	}
}
