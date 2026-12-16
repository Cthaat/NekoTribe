// 本文件定义媒体异步删除出站队列（n_media_delete_outbox）的数据模型、存储适配器接口与事务内入队逻辑。
// 核心流程：删除媒体资产的事务锁定资产记录后调用 enqueueMediaDelete，解析原图/缩略图/中等预览图对应的托管对象键，
// 校验无跨表引用并通过 MediaDeleteAdapter.Reserve 签发内容摘要或 S3 版本证明，最后将待删记录持久化写入出站表，
// 交由 media_delete_replay.go 异步认领并执行物理删除。
package server

import (
	"context"
	"database/sql"
	"net/url"
	"os"
	"strings"
	"unicode/utf8"
)

// MediaDeleteObject is the complete provenance lookup tuple shared by R3.
// 描述单个待清理存储对象的完整归属与定位信息（媒体 ID、所有者、对象角色、存储后端及对象键）。
type MediaDeleteObject struct {
	MediaID, OwnerID              int64
	Role, StoreKind, StoreID, Key string
}

// MediaDeleteIdentity 保存对象在删除预留时刻的内容或版本身份证明（fenced-sha256 或 s3-version）。
type MediaDeleteIdentity struct {
	Kind, Value string
}

// MediaDeleteIntent 表示一条完整的异步删除意图，在对象定位与身份证明之上附加租约代次 Epoch 用于防脑裂围栏。
type MediaDeleteIntent struct {
	MediaDeleteObject
	MediaDeleteIdentity
	Epoch int64
}

// Reserve proves each role under the namespace/key exclusion and makes its
// reservation durable in tx. Repeated keys share the exclusion, which survives an ambiguous commit.
// WithClaim verifies continuity and binding, fences all writers for the epoch,
// and audits act. It supplies a pinned local volume or attests the S3 namespace
// and protection against exposing older versions. Acknowledgement requires act's observation.
// MediaDeleteAdapter 抽象存储侧的删除预留与租约围栏协议：Reserve 在事务内签发并持久化对象证明，
// WithClaim 在回放阶段校验租约连续性与写者隔离，并向回调提供安全隔离的存储上下文。
type MediaDeleteAdapter interface {
	Reserve(context.Context, *sql.Tx, MediaDeleteObject) (MediaDeleteIdentity, error)
	WithClaim(ctx context.Context, tx *sql.Tx, intent MediaDeleteIntent, act func(*os.Root) (MediaDeleteDecision, error)) (MediaDeleteDecision, error)
}

// MediaDeleteDecision 表示单次对象物理删除尝试的判定结论，决定出站任务流转为 done、pending 还是 held。
type MediaDeleteDecision string

const (
	// DeleteRemoved 表示对象已通过校验并被本次执行成功物理移除。
	DeleteRemoved   MediaDeleteDecision = "removed"
	// DeleteAbsent 表示对象及其目标版本在存储后端中本已不存在，可视为清理完成。
	DeleteAbsent    MediaDeleteDecision = "already-absent"
	// DeleteShared 表示对象已被覆写、版本变化或仍被其他记录引用，禁止删除并需挂起。
	DeleteShared    MediaDeleteDecision = "changed/shared"
	// DeleteUnknown 表示配置/权限/路径类型异常导致无法安全判断对象归属，需挂起待查。
	DeleteUnknown   MediaDeleteDecision = "unknown"
	// DeleteTransient 表示遇到可重试的瞬时 I/O、网络或租约错误，退回 pending 稍后重试。
	DeleteTransient MediaDeleteDecision = "transient"
)

// cleanupBinding 提取当前存储配置对应的清理目标绑定（storeKind 与 storeID）；
// 若配置不受支持或 storeID 不符合安全模式则返回空字符串，阻断误删跨环境对象。
func (cfg LocalStorageConfig) cleanupBinding() (kind, id string) {
	switch {
	case cfg.Unsupported:
		return "", ""
	case cfg.provider == "s3" && cfg.s3 != nil:
		kind, id = "s3", cfg.storeID
	case (cfg.provider == "" || cfg.provider == "local") && cfg.s3 == nil:
		kind, id = "local", cfg.localStoreID
	}
	if !storeIDPattern.MatchString(id) {
		return "", ""
	}
	return kind, id
}

// checkDeleteOutbox 校验数据库是否具备 media-delete-outbox 功能所需的表结构与约束。
func checkDeleteOutbox(ctx context.Context, q schemaQueryer, c *schemaCatalog) error {
	if c == nil {
		return errMediaSchema
	}
	return validateFeatureSchema(ctx, q, *c, "media-delete-outbox")
}

// validCleanupIdentity 校验证明类型与值的合法性：fenced-sha256 须为合法 SHA-256 十六进制串，
// s3-version 仅允许用于 s3 后端且须为非空、非 "null"、无首尾空白和控制字符的合法 UTF-8 串。
func validCleanupIdentity(kind string, identity MediaDeleteIdentity) bool {
	if identity.Kind == "fenced-sha256" {
		return uploadSHA.MatchString(identity.Value)
	}
	return kind == "s3" && identity.Kind == "s3-version" && identity.Value != "" &&
		strings.TrimSpace(identity.Value) == identity.Value && identity.Value != "null" &&
		len(identity.Value) <= 1024 && utf8.ValidString(identity.Value) && !strings.ContainsAny(identity.Value, "\r\n\x00")
}

// A deployment may resolve a recorded historical URL using its provenance
// inventory. An empty key is safe only with affirmative external evidence.
type mediaDeleteURLResolver interface {
	ResolveRecordedMediaURL(context.Context, *sql.Tx, int64, string, string) (key string, external bool, err error)
}

// recordedDeleteKey 将历史记录中保存的公开/缩略图 URL 还原为受管对象键；
// 依次尝试当前策略（含 CDN / 剥离 CDN）及可选的 mediaDeleteURLResolver，只有存在明确外部证据的 HTTP(S) 外链才允许安全跳过。
func recordedDeleteKey(ctx context.Context, tx *sql.Tx, cfg LocalStorageConfig, policy StorageURLPolicy, media int64, role, raw string) (string, error) {
	value := strings.TrimFunc(raw, jsTrimSpace)
	if value == "" {
		return "", nil
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.User != nil || strings.Contains(value, "\\") {
		return "", errMediaSchema
	}
	// 去除查询参数与锚点后依次按当前配置与无 CDN 配置解析，兼容 CDN 域名变更前的历史记录。
	ref := *parsed
	ref.RawQuery, ref.Fragment, ref.ForceQuery = "", "", false
	if key, err := mediaManagedKey(policy, ref.String()); err != nil || key != "" {
		return key, err
	}
	policy.CDNBaseURL = ""
	if key, err := mediaManagedKey(policy, ref.String()); err != nil || key != "" {
		return key, err
	}
	// 当前配置无法识别时，回退到部署侧提供的历史 URL 溯源解析器。
	if resolver, ok := cfg.DeleteAdapter.(mediaDeleteURLResolver); ok {
		key, external, err := resolver.ResolveRecordedMediaURL(ctx, tx, media, role, value)
		if err == nil && key != "" && !external {
			return key, nil
		}
		if err == nil && key == "" && external && parsed.Host != "" && (parsed.Scheme == "https" || parsed.Scheme == "http") {
			return "", nil
		}
	}
	return "", errMediaSchema
}

// Keys are taken exclusively from the locked asset. A historical recorded
// thumbnail may have a different name; its generation still needs proof.
// enqueueMediaDelete 在媒体资产删除事务中校验待删对象键、确认跨表无其他引用、向适配器预留身份证明，
// 并将去重后的删除任务写入 n_media_delete_outbox 等待后台异步清理。
func enqueueMediaDelete(ctx context.Context, tx *sql.Tx, cfg LocalStorageConfig, policy StorageURLPolicy, media, owner int64, original, public, thumb, medium string) error {
	// 私密媒体必须具备明确的底层 storage_key，禁止仅凭受保护 API 路径推导删除目标。
	if original == "" && public == privateMediaContentPath(media) {
		return errMediaSchema
	}
	if original == "" {
		var err error
		original, err = recordedDeleteKey(ctx, tx, cfg, policy, media, "original", public)
		if err != nil {
			return errMediaSchema
		}
	}
	// 校验缩略图/中等预览图归属关系：存在中等预览图时两者都须隶属原图，且私密媒体不允许伴随公开预览图。
	thumbnail, err := recordedDeleteKey(ctx, tx, cfg, policy, media, "thumb", thumb)
	if err != nil || medium != "" && (!ownedPreviewKey(original, medium, "medium") || !ownedPreviewKey(original, thumbnail, "thumb")) {
		return errMediaSchema
	}
	if isPrivateStorageKey(original) && (thumbnail != "" || medium != "") {
		return errMediaSchema
	}
	kind, storeID := cfg.cleanupBinding()
	var targets []MediaDeleteIntent
	// 逐个校验原图、缩略图与中等图的键格式白名单，并检查除当前媒体外无其他业务记录引用同一对象键。
	for _, object := range []struct{ role, key string }{{"original", original}, {"thumb", thumbnail}, {"medium", medium}} {
		if object.key == "" {
			continue
		}
		key, err := normalizeLocalFileKey(object.key)
		if err != nil || key != object.key || len(key) > 500 || reservedMediaKey(key) ||
			!(strings.HasPrefix(key, "posts/") || strings.HasPrefix(key, "avatars/") || object.role == "original" && isPrivateStorageKey(key)) {
			return errMediaSchema
		}
		if err := checkDeleteObjectReferences(ctx, tx, media, key, media); err != nil {
			return err
		}
		targets = append(targets, MediaDeleteIntent{MediaDeleteObject: MediaDeleteObject{media, owner, object.role, kind, storeID, key}})
	}
	var proven []MediaDeleteIntent
	identities := make(map[string]MediaDeleteIdentity)
	// 为每个待删对象向适配器申请排他预留与身份证明；若多个角色指向同一对象键，要求证明完全一致并合并去重。
	for _, target := range targets {
		if kind == "" || cfg.DeleteAdapter == nil {
			return errMediaSchema
		}
		identity, err := cfg.DeleteAdapter.Reserve(ctx, tx, target.MediaDeleteObject)
		if err != nil || !validCleanupIdentity(kind, identity) {
			return errMediaSchema
		}
		// Every proof is for the same configured store kind and ID.
		if prior, ok := identities[target.Key]; ok {
			if prior != identity {
				return errMediaSchema
			}
			continue
		}
		identities[target.Key] = identity
		target.MediaDeleteIdentity = identity
		proven = append(proven, target)
	}
	// 将已获证明的任务以 pending 初始状态批量落入出站表，事务提交后由后台扫盘任务接管。
	for _, target := range proven {
		const insert = `INSERT INTO n_media_delete_outbox
(media_id,object_role,owner_id,store_kind,store_id,object_key,identity_kind,identity_value,state,lease_epoch,next_attempt_at,lease_until)
VALUES (:media,:role,:owner,:kind,:store_id,:object_key,:identity_kind,:identity_value,'pending',0,` + dbUTC + `,NULL)`
		if err := writeOneChatRow(ctx, tx, insert, media, target.Role, owner, kind, storeID, target.Key, target.Kind, target.Value); err != nil {
			return errMediaSchema
		}
	}
	return nil
}
