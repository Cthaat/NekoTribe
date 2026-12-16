// 群组资料与设置更新接口（PATCH /api/v2/groups/{id}）的参数解析、受管媒体锁定及 Oracle 事务更新实现。
// 核心流程：白名单解析待更新字段与标签 -> 事务内锁群组并验证活跃管理员/群主权限 -> 按 media_id 升序锁定头像/封面防死锁与并发删除 -> 动态更新主表与标签后回读最新群详情。
// 关键不变量：lockGroupMediaURLs 同时复用于群帖子附件校验，拒绝指向已删除或已被直连绑定的受管媒体并统一写回规范 public_url。
package server

import (
	"cmp"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

// groupSettingsPatch 承载单次 PATCH 请求解析出的群组列变更与标签全量替换意图。
type groupSettingsPatch struct {
	fields      map[string]any
	tags        []string
	replaceTags bool
}

// groupSettingsStore 定义群组设置更新的持久化接口。
type groupSettingsStore interface {
	PatchGroupSettings(context.Context, int64, int64, groupSettingsPatch, StorageURLPolicy) (groupDetail, error)
}

// groupSettingsColumns 定义允许通过 PATCH 接口修改的 n_groups 字段白名单，用于按固定顺序构造 UPDATE 语句。
var groupSettingsColumns = []string{"name", "description", "avatar_url", "cover_url", "privacy", "join_approval", "post_permission", "category"}

// errGroupImageMissing 表示引用的受管群组图片不存在、已被删除或不可被群组直接引用。
var errGroupImageMissing = &groupMembershipFailure{400, "群组图片不存在或已删除"}

// lockGroupImages 锁定本次更新中涉及的受管头像与封面媒体，并将规范化后的 public_url 回写到 fields 中。
func lockGroupImages(ctx context.Context, tx *sql.Tx, fields map[string]any, storage StorageURLPolicy) error {
	avatar, _ := fields["avatar_url"].(string)
	cover, _ := fields["cover_url"].(string)
	urls := []string{avatar, cover}
	if err := lockGroupMediaURLs(ctx, tx, urls, storage); err != nil {
		return err
	}
	if urls[0] != avatar {
		fields["avatar_url"] = urls[0]
	}
	if urls[1] != cover {
		fields["cover_url"] = urls[1]
	}
	return nil
}

// lockGroupMediaURLs 在事务中核验并锁定 urls 中属于本站受管存储的媒体资产，阻止并发删图并原地替换为数据库中的规范 public_url。
func lockGroupMediaURLs(ctx context.Context, tx *sql.Tx, urls []string, storage StorageURLPolicy) error {
	keys := make([]string, 0, len(urls))
	targets := make(map[int]string)
	// 从入参 URL 中提取受管存储键；外链（key 为空）跳过锁定，草稿模式下额外识别预览别名键。
	for index, url := range urls {
		var key string
		if mediaDraftEnabled(ctx) {
			var err error
			key, err = previewAliasKey(storage, url)
			if err != nil {
				return errGroupImageMissing
			}
		} else {
			key = managedGroupImageKey(storage, url)
		}
		if key != "" {
			targets[index] = key
			if !slices.Contains(keys, key) {
				keys = append(keys, key)
			}
		}
	}
	type mediaRow struct {
		id  int64
		key string
	}
	matches := make([]mediaRow, 0, len(keys))
	lookup, lock := mediaReferences.LookupGroupImages, mediaReferences.LockGroupImage
	if mediaDraftEnabled(ctx) {
		lookup = strings.Replace(lookup, "FROM n_media_assets", "FROM "+previewAssetKeys, 1)
		lock = `SELECT m.public_url FROM n_media_assets m WHERE m.media_id=:media_id AND EXISTS (SELECT 1 FROM ` + previewAssetKeys + ` k WHERE k.media_id=m.media_id AND k.storage_key=:storage_key) FOR UPDATE`
	}
	// 契约查询 SQL 接受一对绑定键，因此按 2 个一组分批查出所有待锁媒体的 media_id。
	for pair := range slices.Chunk(keys, 2) {
		rows, err := tx.QueryContext(ctx, lookup,
			sql.Named("first_key", pair[0]), sql.Named("second_key", pair[len(pair)-1]))
		if err != nil {
			return errSessionStore
		}
		for rows.Next() {
			var media mediaRow
			if err := rows.Scan(&media.id, &media.key); err != nil {
				_ = rows.Close()
				return errSessionStore
			}
			matches = append(matches, media)
		}
		if closeErr := rows.Close(); closeErr != nil || rows.Err() != nil {
			return errSessionStore
		}
	}
	// 若命中数量与去重后的受管键数量不一致，说明存在无效或已删资源。
	if len(matches) != len(keys) {
		return errGroupImageMissing
	}
	// 按 media_id 升序加 FOR UPDATE 行锁，消除多图并发引用或删除时的交叉死锁风险。
	slices.SortFunc(matches, func(a, b mediaRow) int { return cmp.Compare(a.id, b.id) })
	locked := make(map[string]string, len(keys))
	for _, media := range matches {
		var url string
		err := tx.QueryRowContext(ctx, lock,
			sql.Named("media_id", media.id), sql.Named("storage_key", media.key)).Scan(&url)
		if errors.Is(err, sql.ErrNoRows) || err == nil && url == "" {
			return errGroupImageMissing
		}
		if err != nil {
			return errSessionStore
		}
		// 拒绝引用已直连绑定到私密/专属会话资产的媒体，防止跨上下文泄露资源。
		linked, err := directAssetLinked(ctx, tx, sql.Named("media_id", media.id))
		if err != nil {
			return err
		}
		if linked {
			return errGroupImageMissing
		}
		locked[media.key] = url
	}
	// 将受管位置回写为已锁定的规范 public_url。
	for index, key := range targets {
		url := locked[key]
		if url == "" {
			return errGroupImageMissing
		}
		urls[index] = url
	}
	return nil
}

const groupClearTagsSQL = "DELETE FROM n_group_tags WHERE group_id=:group_id"
const groupInsertTagSQL = "INSERT INTO n_group_tags (group_id,tag,tag_lower) VALUES (:group_id,:tag,:tag_lower)"

// parseGroupSettings 解析并校验 PATCH 请求体中的群设置字段与标签数组，返回空字符串代表合法。
func parseGroupSettings(raw []byte) (groupSettingsPatch, string) {
	var input map[string]json.RawMessage
	patch := groupSettingsPatch{fields: make(map[string]any)}
	if json.Unmarshal(raw, &input) != nil || input == nil {
		return patch, "请求体必须是 JSON 对象"
	}
	for _, key := range groupSettingsColumns {
		value, found := input[key]
		if !found {
			continue
		}
		// join_approval 在 JSON 中为布尔值，映射为 Oracle 数值标志位 0/1。
		if key == "join_approval" {
			var b *bool
			if json.Unmarshal(value, &b) != nil || b == nil {
				return patch, key + " 参数错误"
			}
			n := 0
			if *b {
				n = 1
			}
			patch.fields[key] = n
			continue
		}
		var text *string
		if json.Unmarshal(value, &text) != nil {
			return patch, key + " 参数错误"
		}
		nullable := key == "description" || key == "avatar_url" || key == "cover_url" || key == "category"
		if text == nil {
			if !nullable {
				return patch, key + " 参数错误"
			}
			patch.fields[key] = nil
			continue
		}
		s := *text
		switch key {
		case "name":
			if strings.TrimFunc(s, jsTrimSpace) == "" || len(s) > 100 {
				return patch, key + " 参数错误"
			}
		case "description", "avatar_url", "cover_url":
			if len(s) > 500 {
				return patch, key + " 参数错误"
			}
		case "privacy":
			if !slices.Contains([]string{"public", "private", "secret"}, s) {
				return patch, key + " 参数错误"
			}
		case "post_permission":
			if !slices.Contains([]string{"all", "admin_only", "moderator_up"}, s) {
				return patch, key + " 参数错误"
			}
		case "category":
			s = strings.TrimFunc(s, jsTrimSpace)
			if s != "" && !slices.Contains([]string{"tech", "game", "music", "art", "life", "study", "work", "other"}, s) {
				return patch, key + " 参数错误"
			}
		}
		// 可空字段传空字符串与传 null 等效，统一清空为 NULL。
		if s == "" && nullable {
			patch.fields[key] = nil
		} else {
			patch.fields[key] = s
		}
	}
	rawTags, found := input["tags"]
	if !found {
		return patch, ""
	}
	var tags []*string
	if json.Unmarshal(rawTags, &tags) != nil || tags == nil {
		return patch, "tags 参数错误"
	}
	for _, tag := range tags {
		if tag == nil {
			return patch, "tags 参数错误"
		}
	}
	// 规范化标签：去首尾空白与前导 #、保证原串与小写串均不超过 50 字节、大小写不敏感去重并截断至最多 8 个。
	patch.replaceTags = true
	seen := make(map[string]bool)
	lower := cases.Lower(language.Und)
	for _, tag := range tags {
		s := strings.TrimFunc(strings.TrimPrefix(strings.TrimFunc(*tag, jsTrimSpace), "#"), jsTrimSpace)
		for len(s) > 50 || len(lower.String(s)) > 50 {
			_, size := utf8.DecodeLastRuneInString(s)
			s = s[:len(s)-size]
		}
		key := lower.String(s)
		if s == "" || seen[key] {
			continue
		}
		seen[key] = true
		patch.tags = append(patch.tags, s)
		if len(patch.tags) == 8 {
			break
		}
	}
	return patch, ""
}

// PatchGroupSettings 在单事务中校验管理员/群主权限、锁定引用的受管图片、更新群资料与标签并回读完整群组详情。
func (s OracleSessions) PatchGroupSettings(ctx context.Context, viewer, group int64, patch groupSettingsPatch, storage StorageURLPolicy) (groupDetail, error) {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return groupDetail{}, errSessionStore
	}
	defer tx.Rollback()
	gb := sql.Named("group_id", group)
	var owner, approval, active, deleted int64
	var privacy string
	err = tx.QueryRowContext(ctx, membershipGroupSQL, gb).Scan(&owner, &privacy, &approval, &active, &deleted)
	if errors.Is(err, sql.ErrNoRows) || err == nil && (active != 1 || deleted != 0) {
		return groupDetail{}, errGroupDetailMissing
	}
	if err != nil {
		return groupDetail{}, errSessionStore
	}
	// 仅活跃的管理员或与主表 owner_id 一致的群主可修改群设置（版主与普通成员无权修改）。
	var role, status string
	err = tx.QueryRowContext(ctx, membershipReadSQL, gb, sql.Named("user_id", viewer)).Scan(&role, &status)
	if errors.Is(err, sql.ErrNoRows) || err == nil && (status != "active" || !(role == "admin" || role == "owner" && owner == viewer)) {
		return groupDetail{}, &groupMembershipFailure{422, "无权修改群组"}
	}
	if err != nil {
		return groupDetail{}, errSessionStore
	}
	if err := lockGroupImages(ctx, tx, patch.fields, storage); err != nil {
		return groupDetail{}, err
	}
	// 仅基于预定义白名单列拼接 SET 子句，即使仅替换标签也同步刷新 updated_at。
	args := []any{gb}
	var clauses []string
	for _, key := range groupSettingsColumns {
		if value, ok := patch.fields[key]; ok {
			clauses = append(clauses, key+"=:"+key)
			args = append(args, sql.Named(key, value))
		}
	}
	if len(clauses) > 0 || patch.replaceTags {
		clauses = append(clauses, "updated_at=SYSTIMESTAMP")
		if writeOneChatRow(ctx, tx, "UPDATE n_groups SET "+strings.Join(clauses, ",")+" WHERE group_id=:group_id", args...) != nil {
			return groupDetail{}, errSessionStore
		}
	}
	if patch.replaceTags {
		if _, err := tx.ExecContext(ctx, groupClearTagsSQL, gb); err != nil {
			return groupDetail{}, errSessionStore
		}
		if insertGroupTags(ctx, tx, gb, patch.tags) != nil {
			return groupDetail{}, errSessionStore
		}
	}
	// 在同一事务内回读更新后的群组详情再提交，确保返回给调用方的数据与提交状态一致。
	result, err := readGroupDetail(ctx, tx, viewer, groupLookup{id: group}, storage)
	if err != nil {
		return groupDetail{}, err
	}
	if tx.Commit() != nil {
		return groupDetail{}, errSessionStore
	}
	return result, nil
}

// insertGroupTags 将已规范化去重的标签逐条写入 n_group_tags，同时保存原始大小写与小写检索键。
func insertGroupTags(ctx context.Context, tx *sql.Tx, group sql.NamedArg, tags []string) error {
	lower := cases.Lower(language.Und)
	for _, tag := range tags {
		if err := writeOneChatRow(ctx, tx, groupInsertTagSQL, group, sql.Named("tag", tag), sql.Named("tag_lower", lower.String(tag))); err != nil {
			return err
		}
	}
	return nil
}

// groupSettingsRoute 处理 PATCH /api/v2/groups/{id} 请求。
func groupSettingsRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, storage StorageURLPolicy) bool {
	id, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/v2/groups/")
	if r.Method != http.MethodPatch || !ok || id == "" || strings.Contains(id, "/") {
		return false
	}
	viewer, group, ok := interactionIdentity(w, r, codec, repo, id)
	if !ok {
		return true
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, (1<<20)+1))
	if err != nil || len(raw) > 1<<20 {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return true
	}
	patch, validation := parseGroupSettings(raw)
	if validation != "" {
		respond(w, 400, 40001, validation, nil)
		return true
	}
	store, ok := repo.(groupSettingsStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	result, err := store.PatchGroupSettings(r.Context(), viewer, group, patch, storage)
	var failure *groupMembershipFailure
	switch {
	case errors.As(err, &failure):
		respond(w, failure.status, failure.status*100+1, failure.message, nil)
	case errors.Is(err, errGroupDetailMissing):
		respond(w, 404, 40401, "群组不存在", nil)
	case errors.Is(err, errGroupOwnerMissing):
		respond(w, 404, 40401, "用户不存在", nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		respond(w, 200, 200, "group updated", result)
	}
	return true
}
