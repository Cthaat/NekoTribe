// 本文件实现分片上传完成接口（POST /api/v2/media/uploads/{upload_id}/complete）及完成编排流程 finishClaim，
// 涵盖幂等重放、租约续期保活、S3 合并校验、发布转正、Oracle 围栏式提交与暂存对象清理。
// 上下游交互：HTTP 入口 completeMultipart 调用 multipart_claim.go 认领会话并进入 finishClaim；
// finishClaim 同时被后台恢复任务 multipart_resume.go 复用，串联 multipart_lease.go、multipart_objects.go 与 multipart_stage_cleanup.go。
// 关键不变量：数据库资产入库与会话 complete 跃迁在同一事务内受 lease_epoch 与租约有效期围栏保护；暂存对象仅在提交成功后清理。
package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// mediaQueryRow 抽象单行查询能力，使 readyUpload 与 verifyPublished 同时兼容 *sql.DB 与 *sql.Tx。
type mediaQueryRow interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

// readyUpload 按会话的 media_id、属主与权威最终键读取已就绪的媒体资产并规范化对外 URL；
// 用于首次提交后的事务内回读以及对已 complete 会话的幂等重放。
func readyUpload(ctx context.Context, q mediaQueryRow, u uploadSession, policy StorageURLPolicy) (PostMedia, error) {
	const query = `SELECT ma.media_id,ma.media_type,ma.file_name,ma.public_url,ma.file_size,ma.mime_type,ma.width,ma.height,ma.duration,ma.thumbnail_url,ma.alt_text,ma.description,ma.status,ma.created_at FROM n_media_assets ma WHERE ma.media_id=:id AND ma.owner_user_id=:owner AND ma.status='ready' AND ma.storage_key=:key`
	media, e := scanPreviewMedia(ctx, q.QueryRowContext(ctx, previewSelect(ctx, query), u.MediaID, u.Owner, u.finalKey()))
	if errors.Is(e, sql.ErrNoRows) {
		return media, claimError(404)
	}
	if e != nil {
		return media, e
	}
	e = normalizePostMedia(policy, &media)
	return media, e
}
// commitUpload 在单事务内以 lease_epoch 与未过期租约作为乐观围栏将上传会话置为 complete，
// 同步写入状态为 ready 的 n_media_assets 记录（非公开域附带 access_scope），并回读规范化后的 PostMedia。
// 若租约失效或被其他处理者抢占导致影响行数不为 1，回滚并返回 claimError(409)。
func (s OracleSessions) commitUpload(ctx context.Context, u uploadSession, in mediaUploadInput, policy StorageURLPolicy) (PostMedia, error) {
	var out PostMedia
	tx, e := s.DB.BeginTx(ctx, nil)
	if e != nil {
		return out, e
	}
	defer tx.Rollback()
	// 围栏式提交：确保提交瞬间仍持有原始 lease_epoch、一致的回执指纹且未超过 lease_until。
	res, e := tx.ExecContext(ctx, `UPDATE n_media_upload_sessions SET state='complete',lease_until=NULL WHERE upload_id=:id AND owner_id=:owner AND state='verifying' AND lease_epoch=:epoch AND receipt_sha256=:fp AND lease_until>`+dbUTC, u.ID, u.Owner, u.Epoch, u.Fingerprint)
	if e != nil {
		return out, e
	}
	n, e := res.RowsAffected()
	if e != nil {
		return out, e
	}
	if n != 1 {
		return out, claimError(409)
	}
	cols := "media_id,owner_user_id,storage_key,public_url,file_name,file_size,media_type,mime_type,width,height,alt_text,description,thumbnail_url,blurhash,medium_storage_key,status"
	vals := ":media_id,:owner_id,:object_key,:public_url,:file_name,:file_size,:media_type,:mime_type,:media_width,:media_height,:alt_text,:description,:thumb_url,:blurhash,:medium_key,'ready'"
	args := []any{u.MediaID, u.Owner, in.Key, in.PublicURL, u.Name, u.Size, in.MediaType, in.MIMEType, in.Width, in.Height, u.Alt, u.Description, in.ThumbnailURL, in.BlurHash, in.MediumKey}
	if u.Scope != "public" {
		// 仅非公开媒体显式写入 access_scope 列，兼容公开路径默认约束。
		cols += ",access_scope"
		vals += ",:scope"
		args = append(args, u.Scope)
	}
	if _, e = tx.ExecContext(ctx, "INSERT INTO n_media_assets ("+cols+") VALUES ("+vals+")", args...); e != nil {
		return out, e
	}
	out, e = readyUpload(ctx, tx, u, policy)
	if e != nil {
		return out, e
	}
	return out, tx.Commit()
}

// multipartCompleteStore 聚合分片上传完成阶段所需的租约认领、续期、状态回退、提交与重放存储契约。
type multipartCompleteStore interface {
	renewUpload(context.Context, uploadSession) error
	takeUpload(context.Context, string, int64, []partReceipt, LocalStorageConfig) (uploadSession, error)
	updateUpload(context.Context, uploadSession, string) error
	commitUpload(context.Context, uploadSession, mediaUploadInput, StorageURLPolicy) (PostMedia, error)
	replayUpload(context.Context, uploadSession, StorageURLPolicy) (PostMedia, error)
}

// replayUpload 为重复提交相同分片回执的已完成会话直接回读已发布的媒体对象，实现幂等响应。
func (s OracleSessions) replayUpload(ctx context.Context, u uploadSession, p StorageURLPolicy) (PostMedia, error) {
	return readyUpload(ctx, s.DB, u, p)
}

// completeMultipart 处理 POST /api/v2/media/uploads/{id}/complete：
// 完成鉴权、分片回执解析、schema 就绪检查、延长请求/写超时，再根据会话状态执行幂等重放或 finishClaim 全流程。
func completeMultipart(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, c RefreshConfig, id string) {
	owner, initStore, ok := uploadActor(w, r, codec, repo)
	if !ok {
		return
	}
	fields, ok := uploadBody(r)
	parts, valid := receipts(fields)
	if !ok || !valid || !uploadUUID.MatchString(id) {
		uploadError(w, 400)
		return
	}
	cfg := c.LocalStorage
	ctx := r.Context()
	store, ok := repo.(multipartCompleteStore)
	if !ok || initStore.CheckMultipartSchema(ctx, cfg.mediaCatalog, false) != nil {
		uploadError(w, 503)
		return
	}
	// 大文件校验与预览图渲染耗时较长，显式设置工作超时并放宽底层 HTTP 写截止时间。
	ctx, cancel := context.WithTimeout(ctx, mediaUploadBodyTimeout)
	defer cancel()
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(mediaUploadBodyTimeout + time.Minute))
	u, e := store.takeUpload(ctx, id, owner, parts, cfg)
	if e != nil {
		uploadError(w, claimStatus(e))
		return
	}
	if u.State == "complete" {
		// 会话此前已提交且回执指纹一致：直接重放既有资产，不重复触碰对象存储。
		media, e := store.replayUpload(ctx, u, c.Storage)
		if e != nil {
			uploadError(w, claimStatus(e))
			return
		}
		respond(w, 200, 200, "media uploaded", media)
		return
	}
	media, e := finishClaim(ctx, store, c, u, parts)
	if e != nil {
		uploadError(w, claimStatus(e))
		return
	}
	respond(w, 200, 200, "media uploaded", media)
}

// finishClaim 在已获取校验租约后编排完整发布流水线（同时服务前端直连与后台恢复接管）：
// 1) 启动租约续期心跳；2) 合并并校验暂存文件（400 置 rejected，首次认领的 409 清点冲突回退 open）；
// 3) 写入最终原图及公开预览图；4) 归一化公开 URL 并执行围栏事务提交；5) 提交后再尽力清理暂存对象。
func finishClaim(ctx context.Context, store multipartCompleteStore, c RefreshConfig, u uploadSession, parts []partReceipt) (PostMedia, error) {
	var empty PostMedia
	cfg := c.LocalStorage
	work, stop := maintainUpload(ctx, store, u)
	defer stop()
	src, e := cfg.s3.verifiedSource(work, u, parts)
	if e != nil {
		// 先停止续期并检查租约是否在中途丢失；若租约已失则禁止覆盖数据库状态，直接返回租约错误。
		if lost := stop(); lost != nil {
			return empty, lost
		}
		// 内容校验不通过（400）标记为终态 rejected；仅对首次认领遇到的分片清点冲突（409）回退为 open 以便客户端重新提交。
		state := ""
		if claimStatus(e) == 400 {
			state = "rejected"
		} else if claimStatus(e) == 409 && u.State == "open" {
			state = "open"
		}
		if state != "" {
			if err := store.updateUpload(ctx, u, state); err != nil {
				return empty, err
			}
		}
		return empty, e
	}
	defer src.close()
	in, e := cfg.s3.publishVerified(work, u, src)
	// 对象转正结束后立即停止心跳并确认租约未在转正过程中失效，再进入 Oracle 围栏提交。
	if lost := stop(); lost != nil {
		return empty, lost
	}
	if e != nil {
		return empty, e
	}
	if u.Scope == "public" {
		in.PublicURL, e = normalizeAvatarURL(c.Storage, in.PublicURL)
		if e != nil {
			return empty, e
		}
		if in.ThumbnailURL != nil {
			canonical, e := normalizeAvatarURL(c.Storage, *in.ThumbnailURL)
			if e != nil {
				return empty, e
			}
			in.ThumbnailURL = &canonical
		}
	}
	media, e := store.commitUpload(ctx, u, in, c.Storage)
	if e != nil {
		return empty, e
	}
	// A lost commit acknowledgement leaves staging and finals intact. The
	// current owner can replay the durable receipt across backends.
	removeCompleteStage(ctx, cfg, u)
	return media, nil
}

// completeUploadID 从路径 /api/v2/media/uploads/{id}/complete 中提取单段 upload_id。
func completeUploadID(path string) (string, bool) {
	rest, ok := strings.CutPrefix(path, "/api/v2/media/uploads/")
	if !ok {
		return "", false
	}
	id, ok := strings.CutSuffix(rest, "/complete")
	return id, ok && id != "" && !strings.Contains(id, "/")
}
