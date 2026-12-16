// 本文件实现分片上传完成请求的回执校验、确定性回执指纹计算，以及基于 Oracle 悲观非阻塞锁（FOR UPDATE NOWAIT）
// 与租约纪元（lease_epoch）的上传认领（claim）与状态回退机制。
// 上下游交互：由 multipart_complete.go（前端提交回执完成上传）调用 takeUpload/updateUpload，
// 由 multipart_resume.go（后台清理协程接管超时 verifying 任务）调用 claimByFingerprint(resumeOnly=true)。
// 关键不变量：同一上传会话任一时刻仅允许一个持有有效租约纪元的处理者推进校验；回执指纹一旦落库即锁定本次待验证的分片集合。
package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"
)

// partReceipt 表示单个已上传分片的编号与对象存储返回的 ETag，同时复用为 S3 CompleteMultipartUpload XML 元素。
type partReceipt struct {
	Number int    `xml:"PartNumber"`
	ETag   string `xml:"ETag"`
}

// receipts 严格解析并校验完成请求体中的 parts 列表：
// 仅允许存在 "parts" 单一顶层键，分片数范围为 [1, 63]（对应 500MB 上限/8MB 分片），
// part_number 必须从 1 严格连续递增，且每个 ETag 须以双引号包裹、不含非法控制字符或内嵌引号。
func receipts(f map[string]json.RawMessage) ([]partReceipt, bool) {
	var list []map[string]json.RawMessage
	if len(f) != 1 || json.Unmarshal(f["parts"], &list) != nil || len(list) < 1 || len(list) > 63 {
		return nil, false
	}
	result := make([]partReceipt, len(list))
	for i, row := range list {
		p := &result[i]
		// 每个分片对象只能包含 part_number 与 etag 两项，防止未知字段绕过契约校验。
		if len(row) != 2 || json.Unmarshal(row["part_number"], &p.Number) != nil || p.Number != i+1 || json.Unmarshal(row["etag"], &p.ETag) != nil {
			return nil, false
		}
		t := p.ETag
		if len(t) < 3 || utf8.RuneCountInString(t) > 256 || t[0] != '"' || t[len(t)-1] != '"' || strings.ContainsAny(t[1:len(t)-1], "\"\r\n") {
			return nil, false
		}
	}
	return result, true
}

// receiptFingerprint 将有序分片回执规范序列化为紧凑 JSON 数组 [[partNumber, etag], ...] 并计算 SHA-256 十六进制指纹，
// 用于在跨实例重试与后台恢复时判定两次提交对应的分片集合是否完全等价。
func receiptFingerprint(parts []partReceipt) string {
	var b strings.Builder
	b.WriteByte('[')
	for i, p := range parts {
		if i > 0 {
			b.WriteByte(',')
		}
		fmt.Fprintf(&b, "[%d,\"", p.Number)
		for _, r := range p.ETag {
			switch r {
			case '"', '\\':
				b.WriteByte('\\')
				b.WriteRune(r)
			case '\b':
				b.WriteString("\\b")
			case '\f':
				b.WriteString("\\f")
			case '\n':
				b.WriteString("\\n")
			case '\r':
				b.WriteString("\\r")
			case '\t':
				b.WriteString("\\t")
			default:
				if r < 32 {
					fmt.Fprintf(&b, "\\u%04x", r)
				} else {
					b.WriteRune(r)
				}
			}
		}
		b.WriteString("\"]")
	}
	b.WriteByte(']')
	d := sha256.Sum256([]byte(b.String()))
	return hex.EncodeToString(d[:])
}

// dbUTC 为 Oracle 数据库端 UTC 当前时间戳表达式，统一由数据库时钟裁决过期与租约边界，避免多应用节点时钟漂移。
const dbUTC = "SYS_EXTRACT_UTC(SYSTIMESTAMP)"

// takeUpload 为前端完成请求认领上传会话：先计算分片回执指纹，再委托 claimByFingerprint 推进状态并获取 300 秒校验租约。
func (s OracleSessions) takeUpload(ctx context.Context, id string, owner int64, parts []partReceipt, cfg LocalStorageConfig) (uploadSession, error) {
	return s.claimByFingerprint(ctx, id, owner, receiptFingerprint(parts), len(parts), cfg, false)
}

// claimByFingerprint 在事务内以 FOR UPDATE NOWAIT 锁定上传会话并校验状态机跃迁条件：
// - 若 resumeOnly=true（后台接管路径），仅允许接管租约已过期且持久化指纹匹配的 verifying 会话；
// - 若会话已 complete 且指纹一致，不修改租约直接返回，供上层幂等重放资产结果；
// - 认领成功时原子递增 lease_epoch 并授予 300 秒校验租约，防止并发或延迟旧请求越权提交。
func (s OracleSessions) claimByFingerprint(ctx context.Context, id string, owner int64, fp string, count int, cfg LocalStorageConfig, resumeOnly bool) (uploadSession, error) {
	var u uploadSession
	tx, e := s.DB.BeginTx(ctx, nil)
	if e != nil {
		return u, e
	}
	defer tx.Rollback()
	var receipt, alt, desc sql.NullString
	var openTime, leased int
	// 使用 NOWAIT 避免同一上传会话并发 complete 请求阻塞等待数据库连接池，锁冲突立即返回 409。
	e = tx.QueryRowContext(ctx, `SELECT upload_id,owner_id,media_id,access_scope,file_name,mime_type,expected_size,expected_sha256,alt_text,description,store_id,staging_key,provider_upload_id,state,receipt_sha256,lease_epoch,
 CASE WHEN expires_at>`+dbUTC+` THEN 1 ELSE 0 END, CASE WHEN lease_until>`+dbUTC+` THEN 1 ELSE 0 END FROM n_media_upload_sessions WHERE upload_id=:id AND owner_id=:owner FOR UPDATE NOWAIT`, id, owner).Scan(&u.ID, &u.Owner, &u.MediaID, &u.Scope, &u.Name, &u.MIME, &u.Size, &u.Digest, &alt, &desc, &u.Store, &u.Stage, &u.Provider, &u.State, &receipt, &u.Epoch, &openTime, &leased)
	if errors.Is(e, sql.ErrNoRows) {
		return u, claimError(404)
	}
	if oracleErrorCode(e, "ORA-00054") {
		return u, claimError(409)
	}
	if e != nil {
		return u, e
	}
	u.Alt, u.Description = alt.String, desc.String
	u.Fingerprint = fp
	if resumeOnly && (u.State != "verifying" || receipt.String != fp || !uploadSHA.MatchString(fp)) {
		return u, claimError(409)
	}
	switch u.State {
	case "rejected", "expired":
		return u, claimError(404)
	case "open":
		if openTime == 0 {
			return u, claimError(404)
		}
	case "verifying", "complete":
		// 已进入校验或完成态的会话绑定首个受理的回执指纹，不同分片组合一律按冲突拒绝。
		if u.Fingerprint != receipt.String {
			return u, claimError(409)
		}
	default:
		return u, claimError(503)
	}
	if !resumeOnly && count != partCount(u.Size) {
		return u, claimError(400)
	}
	if !u.validStore(cfg) {
		return u, claimError(503)
	}
	if u.Scope != "public" && u.Scope != "chat" && u.Scope != "post" {
		return u, claimError(503)
	}
	if u.Scope != "public" {
		// 非公开媒体写入前二次核验库表 access_scope 约束就绪，避免降级库误发私有对象。
		if e = checkMultipartScope(ctx, tx); e != nil {
			return u, e
		}
	}
	if u.State == "complete" {
		return u, nil
	}
	if u.State == "verifying" && leased != 0 {
		// 尚在有效租约期内的 verifying 任务说明另一处理者正在执行校验，拒绝抢占。
		return u, claimError(409)
	}
	// 以 lease_epoch 乐观围栏 + 数据库时钟再次兜底校验前置条件，写入新租约并递增纪元号。
	res, e := tx.ExecContext(ctx, `UPDATE n_media_upload_sessions SET state='verifying',receipt_sha256=:fp,lease_epoch=lease_epoch+1,lease_until=`+dbUTC+`+NUMTODSINTERVAL(300,'SECOND') WHERE upload_id=:id AND owner_id=:owner AND lease_epoch=:epoch AND ((state='open' AND expires_at>`+dbUTC+`) OR (state='verifying' AND receipt_sha256=:fp AND lease_until<=`+dbUTC+`))`, sql.Named("fp", u.Fingerprint), sql.Named("id", id), sql.Named("owner", owner), sql.Named("epoch", u.Epoch))
	if e != nil {
		return u, e
	}
	n, e := res.RowsAffected()
	if e != nil {
		return u, e
	}
	if n != 1 {
		if u.State == "open" {
			return u, claimError(404)
		}
		return u, claimError(409)
	}
	u.Epoch++
	if e = tx.Commit(); e != nil {
		return u, e
	}
	return u, nil
}

// updateUpload 在持有有效租约纪元的前提下将 verifying 会话迁移为目标状态（如 rejected 或回退 open）并释放租约；
// 仅当回退为 open 时清空 receipt_sha256，允许客户端修正分片后重新发起 complete。
func (s OracleSessions) updateUpload(ctx context.Context, u uploadSession, state string) error {
	// Only an inventory conflict before completion can reopen for a new receipt.
	res, e := s.DB.ExecContext(ctx, `UPDATE n_media_upload_sessions SET state=:state,lease_until=NULL,receipt_sha256=CASE WHEN :state='open' THEN NULL ELSE receipt_sha256 END WHERE upload_id=:id AND owner_id=:owner AND lease_epoch=:epoch AND state='verifying' AND receipt_sha256=:fp AND lease_until>`+dbUTC, sql.Named("state", state), sql.Named("id", u.ID), sql.Named("owner", u.Owner), sql.Named("epoch", u.Epoch), sql.Named("fp", u.Fingerprint))
	if e != nil {
		return e
	}
	n, e := res.RowsAffected()
	if e != nil {
		return e
	}
	if n != 1 {
		return claimError(409)
	}
	return nil
}
