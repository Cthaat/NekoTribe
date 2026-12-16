// ai_moderation_vision.go 负责 AI 审核建议多模态（图片）证据的查询、过滤、二进制读取与一致性复核。
// 下游依赖 ai_vision.go 的通用媒体读取能力，上游供 ai_moderation_advice.go 生成与验证 v2 图文审核建议。
// 关键不变量：仅允许 public 作用域的合法媒体参与审核，严格遵守图片张数与总字节数上限，
// 且复核时要求媒体集合的顺序、ID、版本哈希与累计大小与原始快照完全一致。
package server

import (
	"context"
	"database/sql"
	"errors"

	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

// moderationHasImages 判断目标类型是否允许携带帖子配图参与视觉审核。
func moderationHasImages(kind string) bool {
	return kind == "post" || kind == "group_post"
}

// moderationImageQuery 按目标类型（普通帖/群组帖）与批量/单条模式选取对应的视觉契约 SQL。
func moderationImageQuery(kind string, multiple bool) string {
	key := "moderation_image"
	if kind == "group_post" {
		key = "moderation_group_image"
	}
	if multiple {
		key += "s"
	}
	return visionContract.SQL[key]
}

// readModerationVisionImages 在事务中查询审核员可见的目标帖子附带图片列表，
// 若查询结果超出 MaxVisionImages 上限则视为异常状态并拒绝处理。
func readModerationVisionImages(ctx context.Context, tx *sql.Tx, actor int64, target moderationTargetReference) ([]storedVisionImage, error) {
	rows, err := tx.QueryContext(ctx, moderationImageQuery(target.Kind, true), sql.Named("viewer_id", actor), sql.Named("post_id", target.PostID))
	if err != nil {
		return nil, errSessionStore
	}
	defer rows.Close()
	images := make([]storedVisionImage, 0, ai.MaxVisionImages)
	for rows.Next() {
		image, err := scanVisionImage(rows)
		if err != nil || len(images) == ai.MaxVisionImages {
			return nil, errSessionStore
		}
		images = append(images, image)
	}
	if rows.Err() != nil {
		return nil, errSessionStore
	}
	return images, nil
}

// eligibleModerationVisionImage 校验图片是否满足审核输入门槛：仅允许 public 作用域且类型/大小与存储键均合法。
func eligibleModerationVisionImage(image storedVisionImage) bool {
	_, keyErr := image.storageKey()
	return validVisionMediaID(image.ID) && image.Scope == "public" && image.validTypeAndSize() && keyErr == nil
}

// moderationVisionInputs 将候选数据库图片行读取为模型输入字节和对应的版本引用清单；
// 过程中按 ID 去重并受张数及总字节预算约束，单张读取失败时降级跳过而非中止整体流程。
func moderationVisionInputs(ctx context.Context, storage LocalStorageConfig, rows []storedVisionImage) ([]ai.VisionImage, []visionImageReference) {
	var inputs []ai.VisionImage
	var refs []visionImageReference
	seen := make(map[int64]bool, len(rows))
	remaining := int64(ai.MaxVisionTotalBytes)
	for _, row := range rows {
		if len(inputs) >= ai.MaxVisionImages {
			break
		}
		if seen[row.ID] || row.Size > remaining || !eligibleModerationVisionImage(row) {
			continue
		}
		image, err := readStoredVisionImage(ctx, storage, row)
		if err != nil {
			continue
		}
		seen[row.ID] = true
		remaining -= int64(len(image.Data))
		inputs = append(inputs, image)
		refs = append(refs, row.reference())
	}
	return inputs, refs
}

// validModerationImageReferences 校验已持久化的图片引用数组非空、未超数量上限、无重复 ID 且版本哈希格式有效。
func validModerationImageReferences(refs []visionImageReference) bool {
	if len(refs) == 0 || len(refs) > ai.MaxVisionImages {
		return false
	}
	seen := make(map[int64]bool, len(refs))
	for _, ref := range refs {
		if !validVisionMediaID(ref.MediaID) || !moderationDigestHex(ref.Version) || seen[ref.MediaID] {
			return false
		}
		seen[ref.MediaID] = true
	}
	return true
}

// validateModerationImageReferences 将记录中的图片引用与最新查询行逐项比对，
// 任一位置不匹配、准入条件失效或总大小超限均判定为快照冲突。
func validateModerationImageReferences(refs []visionImageReference, rows []storedVisionImage) error {
	if !validModerationImageReferences(refs) || len(refs) != len(rows) {
		return errConversationConflict
	}
	var total int64
	for i, row := range rows {
		if !eligibleModerationVisionImage(row) || row.reference() != refs[i] {
			return errConversationConflict
		}
		total += row.Size
	}
	if total > ai.MaxVisionTotalBytes {
		return errConversationConflict
	}
	return nil
}

// recheckModerationVisionImages 在调用方事务中按引用清单逐张回查数据库，
// 确保所有参与审核的图片仍然可见且版本未发生变化。
func recheckModerationVisionImages(ctx context.Context, tx *sql.Tx, actor int64, record *moderationAdviceRecord) error {
	if !moderationHasImages(record.Target.Kind) || !validModerationImageReferences(record.ImageSources) {
		return errConversationConflict
	}
	rows := make([]storedVisionImage, 0, len(record.ImageSources))
	for _, ref := range record.ImageSources {
		row, err := scanVisionImage(tx.QueryRowContext(ctx, moderationImageQuery(record.Target.Kind, false), sql.Named("viewer_id", actor), sql.Named("post_id", record.Target.PostID), sql.Named("media_id", ref.MediaID)))
		if errors.Is(err, sql.ErrNoRows) {
			return errConversationConflict
		}
		if err != nil {
			return errSessionStore
		}
		rows = append(rows, row)
	}
	return validateModerationImageReferences(record.ImageSources, rows)
}

// verifyModerationVisionInputs 通过独立只读事务复核图文审核记录的当前有效性，
// 供推理前证据阶段检查并主动回滚事务以安全释放连接。
func (s OracleSessions) verifyModerationVisionInputs(ctx context.Context, actor int64, record *moderationAdviceRecord) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return errSessionStore
	}
	defer tx.Rollback()
	if _, err := currentModerationAdvice(ctx, tx, actor, record, false); err != nil {
		return err
	}
	if err := tx.Rollback(); err != nil {
		return errSessionStore
	}
	return nil
}
