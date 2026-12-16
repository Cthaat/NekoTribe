// 本文件负责帖子草稿（普通帖与群组帖）的 Oracle 持久化读写、事务变更及发布后通知派发。
// 上游由草稿 HTTP 接口与后台定时清扫器调用，下游依赖 contracts.PostDraftsSchemaCatalog 契约 SQL、
// 帖子/群组帖创建逻辑及通知发布器；所有写入均在单一事务内校验所有权与状态机不变量。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// postDraftConnection 获取独立数据库连接并在操作前校验 post-drafts 表结构契约，
// 若契约未就绪则立即释放连接并返回 errPostDraftUnavailable，避免后续 SQL 报底层表错误。
func (s OracleSessions) postDraftConnection(ctx context.Context) (*sql.Conn, error) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return nil, errSessionStore
	}
	var catalog schemaCatalog
	if json.Unmarshal(contracts.PostDraftsSchemaCatalog, &catalog) != nil ||
		validateFeatureSchema(ctx, conn, catalog, "post-drafts") != nil {
		_ = conn.Close()
		return nil, errPostDraftUnavailable
	}
	return conn, nil
}

// scanPostDraft 扫描单条草稿记录并重新解析 payload JSON，
// 同时校验数据库列（group_id、status、published_post_id）与载荷结构及 ID 边界一致，防止脏数据透出。
func scanPostDraft(row interface{ Scan(...any) error }) (*postDraftRecord, error) {
	var draft postDraftRecord
	var group, published sql.NullInt64
	var scheduled, lastError sql.NullString
	var payload string
	err := row.Scan(&draft.ID, &draft.owner, &group, &payload, &draft.Status, &scheduled, &published, &lastError, &draft.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, errPostDraftMissing
	}
	if err != nil {
		return nil, errSessionStore
	}
	// 反向解析载荷并与表字段交叉核验，确保群组归属与已发布帖子 ID 满足领域不变量。
	input, err := parsePostDraft([]byte(payload))
	if err != nil || input.group.group != group.Int64 || group.Valid != (input.group.group != 0) ||
		draft.ID < 1 || draft.ID > maxSocketID || draft.owner < 1 ||
		draft.Status == "published" && (!published.Valid || published.Int64 < 1 || published.Int64 > maxSocketID) {
		return nil, errSessionStore
	}
	draft.group, draft.PublishedID = nullableInt(group), nullableInt(published)
	draft.ScheduledAt, draft.LastError = nullableString(scheduled), nullableString(lastError)
	draft.Payload, draft.input = input.json, input
	return &draft, nil
}

// ListPostDrafts 按作者、游标 before_id 与可选群组范围分页查询草稿列表。
// 查询时多取 1 条（limit+1）以判断是否还有下一页，并在超额命中时设置 NextBefore 游标。
func (s OracleSessions) ListPostDrafts(ctx context.Context, owner int64, query postDraftQuery) (postDraftList, error) {
	if query.limit < 1 || query.limit > postDrafts.MaxLimit {
		return postDraftList{}, errPostDraftInvalid
	}
	conn, err := s.postDraftConnection(ctx)
	if err != nil {
		return postDraftList{}, err
	}
	defer conn.Close()
	rows, err := conn.QueryContext(ctx, postDrafts.SQL["list"], sql.Named("owner_id", owner), sql.Named("before_id", nullableViewer(query.before)),
		sql.Named("group_scope", nullableViewer(query.group)), sql.Named("fetch_limit", query.limit+1))
	if err != nil {
		return postDraftList{}, errSessionStore
	}
	defer rows.Close()
	result := postDraftList{Items: make([]postDraftRecord, 0, query.limit)}
	for rows.Next() {
		// 读到第 limit+1 条说明存在后续数据，以当前页最后一条草稿 ID 作为下一页游标并提前结束扫描。
		if len(result.Items) == query.limit {
			result.NextBefore = &result.Items[len(result.Items)-1].ID
			break
		}
		draft, err := scanPostDraft(rows)
		if err != nil {
			return postDraftList{}, err
		}
		result.Items = append(result.Items, *draft)
	}
	if rows.Err() != nil {
		return postDraftList{}, errSessionStore
	}
	return result, nil
}

// postDraftResult 承载单次草稿事务的产出：最新草稿快照及本次新发布的正式帖子 ID（未发布时为 0）。
type postDraftResult struct {
	record    *postDraftRecord
	newPostID int64
}

// postDraftTx 在给定数据库连接上执行草稿事务，出错时显式回滚并将回滚异常归类为存储层错误。
func postDraftTx(ctx context.Context, conn *sql.Conn, work func(*sql.Tx) (postDraftResult, error)) (postDraftResult, error) {
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return postDraftResult{}, errSessionStore
	}
	defer tx.Rollback()
	result, err := work(tx)
	if err != nil {
		// 显式检测回滚错误，避免静默吞掉连接断链或事务中止异常。
		if rollback := tx.Rollback(); rollback != nil && !errors.Is(rollback, sql.ErrTxDone) {
			return postDraftResult{}, errSessionStore
		}
		return postDraftResult{}, err
	}
	if tx.Commit() != nil {
		return postDraftResult{}, errSessionStore
	}
	return result, nil
}

// ChangePostDraft 是草稿创建、编辑、定时、取消定时、发布与删除的统一入口。
// 事务提交并归还数据库连接后，如产生新发布的帖子，再触发异步语义的通知派发。
func (s OracleSessions) ChangePostDraft(ctx context.Context, owner int64, action postDraftAction, config RefreshConfig) (*postDraftRecord, error) {
	conn, err := s.postDraftConnection(ctx)
	if err != nil {
		return nil, err
	}
	result, err := postDraftTx(ctx, conn, func(tx *sql.Tx) (postDraftResult, error) {
		return changePostDraft(ctx, tx, owner, action, config.Storage)
	})
	// 在发送外部通知前提前释放数据库连接，防止通知耗时占用连接池。
	_ = conn.Close()
	if err != nil {
		return nil, err
	}
	s.notifyDraftPublication(ctx, config, result)
	return result.record, nil
}

// changePostDraft 在事务内执行草稿状态机流转：
// create 先取序列 ID，remove 按作者校验行数，其余操作先通过 lock_owner 行锁校验归属并阻断已发布草稿的二次变更。
func changePostDraft(ctx context.Context, tx *sql.Tx, owner int64, action postDraftAction, storage StorageURLPolicy) (postDraftResult, error) {
	user := sql.Named("owner_id", owner)
	if action.kind == "create" {
		if err := tx.QueryRowContext(ctx, "SELECT seq_post_draft_id.NEXTVAL FROM dual").Scan(&action.id); err != nil ||
			action.id < 1 || action.id > maxSocketID {
			return postDraftResult{}, errSessionStore
		}
	}
	key := []any{sql.Named("draft_id", action.id), user}
	if action.kind == "remove" {
		removed, err := postTxExecute(ctx, tx, postDrafts.SQL["remove"], key...)
		if err != nil || removed > 1 {
			return postDraftResult{}, errSessionStore
		}
		if removed == 0 {
			return postDraftResult{}, errPostDraftMissing
		}
		return postDraftResult{}, nil
	}
	var previous *postDraftRecord
	if action.kind != "create" {
		// 非新建操作必须先锁定草稿行，防止与后台定时清扫或并发编辑产生竞态。
		var err error
		previous, err = scanPostDraft(tx.QueryRowContext(ctx, postDrafts.SQL["lock_owner"], key...))
		if err != nil {
			return postDraftResult{}, err
		}
		if action.kind == "publish" {
			return publishPostDraft(ctx, tx, previous, storage)
		}
		// 已发布的草稿属于终态，不允许再被编辑、重新定时或取消定时。
		if previous.Status == "published" {
			return postDraftResult{}, errPostDraftPublished
		}
	}
	binds := append([]any(nil), key...)
	statement := postDrafts.SQL[action.kind]
	switch action.kind {
	case "create", "edit":
		if action.kind == "create" {
			statement = postDrafts.SQL["insert"]
		}
		var group any
		if action.body.group.group != 0 {
			group = action.body.group.group
		}
		binds = append(binds, sql.Named("group_id", group), sql.Named("payload_json", string(action.body.json)))
	case "schedule":
		// 设定定时前预检权限、内容与投票截止时间，尽量在定时阶段暴露非法配置。
		if err := validatePostDraftSchedule(ctx, tx, previous, action.when); err != nil {
			return postDraftResult{}, err
		}
		binds = append(binds, sql.Named("scheduled_at", action.when.Format(postUTCDateLayout)))
	case "unschedule":
	default:
		return postDraftResult{}, errSessionStore
	}
	changed, err := postTxExecute(ctx, tx, statement, binds...)
	if err != nil {
		return postDraftResult{}, err
	}
	// schedule SQL 带有数据库当前时间比较条件，影响 0 行表示计划时间已落于当前时间之前。
	if action.kind == "schedule" && changed == 0 {
		return postDraftResult{}, errPostDraftSchedule
	}
	if changed != 1 {
		return postDraftResult{}, errSessionStore
	}
	draft, err := scanPostDraft(tx.QueryRowContext(ctx, postDrafts.SQL["read"], key...))
	return postDraftResult{record: draft}, err
}

// validatePostDraftSchedule 在草稿设置定时发布前预检业务前置条件：
// 校验投票截止时间必须晚于计划发布时间，校验普通帖/群组帖的发帖资格与内容合法性，并核验扩展表 Schema 可用。
func validatePostDraftSchedule(ctx context.Context, tx *sql.Tx, draft *postDraftRecord, scheduled time.Time) error {
	in := draft.input
	poll := in.regular.Poll
	markdown := in.regular.Markdown
	if draft.group != nil {
		poll = in.group.poll
		markdown = in.group.markdown
	}
	// 投票必须在帖子定时发布之后才会截止，避免发布即过期。
	if poll != nil && !poll.closesAt.After(scheduled) {
		return errPostDraftPollCutoff
	}
	if draft.group == nil {
		if _, err := preparePostCreation(draft.owner, in.regular); err != nil {
			return err
		}
		if err := checkPublishAccess(ctx, tx, draft.owner); err != nil {
			return err
		}
	} else {
		if in.group.content == "" {
			return errPostContentEmpty
		}
		// 群组帖需先锁定群组记录以保证并发封禁/退群检查一致性。
		if err := lockGroupContent(ctx, tx, sql.Named("user_id", draft.owner), sql.Named("group_id", *draft.group)); err != nil {
			return err
		}
		if err := requireGroupPostCreationAccess(ctx, tx, draft.owner, in.group); err != nil {
			return err
		}
	}
	return checkPostCreationExtras(ctx, tx, poll, markdown)
}

// publishPostDraft 在事务内将已加锁的草稿发布为正式普通帖或群组帖。
// 若草稿已是 published 状态则幂等返回；发布完成后原子更新草稿状态与 published_post_id。
func publishPostDraft(ctx context.Context, tx *sql.Tx, draft *postDraftRecord, storage StorageURLPolicy) (postDraftResult, error) {
	if draft.Status == "published" {
		return postDraftResult{record: draft}, nil
	}
	owner, in := draft.owner, draft.input
	var postID int64
	if draft.group == nil {
		// 普通帖发布分支：准备创建载荷 -> 校验扩展表 -> 预留帖子 ID -> 写入主表及关联数据。
		creation, err := preparePostCreation(owner, in.regular)
		if err != nil {
			return postDraftResult{}, err
		}
		if err := checkPostCreationExtras(ctx, tx, creation.Poll, creation.Markdown); err != nil {
			return postDraftResult{}, err
		}
		postID, err = creation.reserveID(ctx, tx, owner)
		if err != nil {
			return postDraftResult{}, err
		}
		if postID < 1 || postID > maxSocketID {
			return postDraftResult{}, errSessionStore
		}
		if err := creation.write(ctx, tx, owner, postID); err != nil {
			return postDraftResult{}, err
		}
	} else {
		// 群组帖发布分支：校验非空正文与扩展表 -> 锁定群组内容 -> 写入群组帖。
		if in.group.content == "" {
			return postDraftResult{}, errPostContentEmpty
		}
		if err := checkPostCreationExtras(ctx, tx, in.group.poll, in.group.markdown); err != nil {
			return postDraftResult{}, err
		}
		if err := lockGroupContent(ctx, tx, sql.Named("user_id", owner), sql.Named("group_id", *draft.group)); err != nil {
			return postDraftResult{}, err
		}
		var err error
		postID, err = createGroupPostOn(ctx, tx, owner, in.group, storage)
		if err != nil {
			return postDraftResult{}, err
		}
	}
	key := []any{sql.Named("draft_id", draft.ID), sql.Named("owner_id", owner)}
	if err := writeOneChatRow(ctx, tx, postDrafts.SQL["published"], append(key, sql.Named("post_id", postID))...); err != nil {
		return postDraftResult{}, err
	}
	record, err := scanPostDraft(tx.QueryRowContext(ctx, postDrafts.SQL["read"], key...))
	return postDraftResult{record: record, newPostID: postID}, err
}

// notifyDraftPublication 在草稿正式发布且事务提交后派发普通帖或群组帖的新帖通知；
// 通知通道异常仅降级记录日志，不影响已持久化的发布结果。
func (s OracleSessions) notifyDraftPublication(ctx context.Context, config RefreshConfig, result postDraftResult) {
	if result.newPostID == 0 {
		return
	}
	draft := result.record
	var err error
	if draft.group == nil {
		err = notifyPostCreated(ctx, s, s, config, draft.owner, result.newPostID, draft.input.regular)
	} else {
		err = notifyGroupPost(ctx, s, s, config, draft.owner, groupPost{
			ID: result.newPostID, Group: *draft.group, Content: draft.input.group.content,
		})
	}
	if err != nil {
		log.Print("post draft publication notification unavailable")
	}
}
