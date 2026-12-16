// ai_vision.go 负责 AI 视觉多模态能力的契约加载、媒体元数据扫描、版本摘要计算，
// 以及从 S3 对象存储或本地目录安全读取图片二进制字节。
// 供 ai_moderation_vision.go 及其他图像理解/标注模块共用。
// 关键不变量：本地路径通过 os.OpenRoot 隔离根目录并逐段拒绝符号链接；
// S3 与本地读取均严格核验未压缩编码、精确字节长度及图片头合法性，防止路径穿越、软链逃逸与超大载荷。
package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

// maxVisionMediaID 限定媒体 ID 不超过 IEEE-754 双精度安全整数上限（2^53 - 1）。
const maxVisionMediaID int64 = 9007199254740991

// 视觉媒体读取与校验领域哨兵错误。
var (
	errVisionImageMissing     = errors.New("vision image unavailable")
	errVisionImageUnsupported = errors.New("vision image type or size unsupported")
	errVisionUnavailable      = errors.New("vision service unavailable")
)

// visionDefinition 定义嵌入的视觉功能契约，包含查询 SQL 以及配图描述/标签输出上限。
type visionDefinition struct {
	SQL             map[string]string `json:"sql"`
	MaxAltTextBytes int               `json:"max_alt_text_bytes"`
	MaxTags         int               `json:"max_tags"`
	MaxTagChars     int               `json:"max_tag_chars"`
}

// visionContract 在启动期加载并强校验视觉契约参数，契约异常则立即 panic。
var visionContract = func() visionDefinition {
	var contract visionDefinition
	if json.Unmarshal(contracts.AIVision, &contract) != nil || contract.MaxAltTextBytes < 1 || contract.MaxTags < 1 || contract.MaxTagChars < 1 {
		panic("invalid AI vision contract")
	}
	return contract
}()

// storedVisionImage 表示从数据库查出的单条视觉媒体记录。
type storedVisionImage struct {
	ID               int64
	Key, Scope, MIME string
	Size             int64
}

// visionImageReference 是持久化到审核建议或快照中的轻量图片版本指纹。
type visionImageReference struct {
	MediaID int64  `json:"media_id"`
	Version string `json:"version"`
}

// reference 基于媒体 ID、存储键、MIME 类型和字节大小计算确定性 SHA-256 版本哈希。
func (image storedVisionImage) reference() visionImageReference {
	hash := sha256.New()
	fmt.Fprintf(hash, "%d\n%s\n%s\n%d", image.ID, image.Key, image.MIME, image.Size)
	return visionImageReference{image.ID, hex.EncodeToString(hash.Sum(nil))}
}

// validVisionMediaID 校验媒体 ID 是否处于 [1, maxVisionMediaID] 安全区间内。
func validVisionMediaID(id int64) bool { return id >= 1 && id <= maxVisionMediaID }

// validTypeAndSize 校验媒体 MIME 类型受视觉模型支持且字节数在允许范围内。
func (image storedVisionImage) validTypeAndSize() bool {
	return ai.IsVisionImageType(image.MIME) && image.Size >= 1 && image.Size <= ai.MaxVisionImageBytes
}

// storageKey 按作用域规范化底层存储路径：post 作用域走私有媒体键规则，public 作用域校验 S3 托管键格式。
func (image storedVisionImage) storageKey() (string, error) {
	switch image.Scope {
	case "post":
		return normalizePrivateMediaStorageKey(image.Key, image.Scope)
	case "public":
		if key, valid := s3ManagedKey(image.Key); valid {
			return key, nil
		}
	}
	return "", errLocalFileKey
}

// scanVisionImage 将数据库结果行扫描为 storedVisionImage，统一处理可空字段。
func scanVisionImage(row interface{ Scan(...any) error }) (storedVisionImage, error) {
	var image storedVisionImage
	var key, mime, scope sql.NullString
	var size sql.NullInt64
	err := row.Scan(&image.ID, &key, &scope, &mime, &size)
	image.Key, image.Scope, image.MIME, image.Size = key.String, scope.String, mime.String, size.Int64
	return image, err
}

// readStoredVisionImage 校验媒体元数据后按存储配置从 S3 或本地磁盘读取图片字节，
// 并复核实际读取字节数与库内记录一致且内容符合目标 MIME 格式。
func readStoredVisionImage(ctx context.Context, config LocalStorageConfig, stored storedVisionImage) (ai.VisionImage, error) {
	if !stored.validTypeAndSize() {
		return ai.VisionImage{}, errVisionImageUnsupported
	}
	key, err := stored.storageKey()
	if err != nil || !validVisionMediaID(stored.ID) {
		return ai.VisionImage{}, errVisionImageMissing
	}
	if config.Unsupported {
		return ai.VisionImage{}, errVisionUnavailable
	}
	var data []byte
	if config.s3 != nil {
		data, err = readS3VisionImage(ctx, config.s3, key, stored.Scope == "post", stored.Size)
	} else {
		data, err = readLocalVisionImage(ctx, config.Root, key, stored.Size)
	}
	if err != nil {
		return ai.VisionImage{}, err
	}
	image := ai.VisionImage{MIMEType: stored.MIME, Data: data}
	if int64(len(data)) != stored.Size || !image.Valid() {
		return ai.VisionImage{}, errVisionImageMissing
	}
	return image, nil
}

// readS3VisionImage 从 S3 签名读取指定对象，拒绝非 identity 压缩编码与不匹配的 Content-Length。
func readS3VisionImage(ctx context.Context, storage *s3Storage, key string, private bool, size int64) ([]byte, error) {
	resp, err := storage.request(ctx, http.MethodGet, key, "", "", "", nil, 0, private)
	if err != nil {
		return nil, errVisionUnavailable
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return nil, errVisionImageMissing
	}
	if resp.StatusCode != http.StatusOK {
		return nil, errVisionUnavailable
	}
	encoding := resp.Header.Get("Content-Encoding")
	if (encoding != "" && !strings.EqualFold(encoding, "identity")) || (resp.ContentLength >= 0 && resp.ContentLength != size) {
		return nil, errVisionImageMissing
	}
	return readVisionImageBytes(ctx, resp.Body, size)
}

// readLocalVisionImage 通过 os.OpenRoot 锚定本地存储目录，逐级检查路径段杜绝符号链接，
// 并验证目标为普通文件且尺寸与数据库元数据完全吻合后再读取字节。
func readLocalVisionImage(ctx context.Context, rootPath, key string, size int64) ([]byte, error) {
	if rootPath == "" {
		rootPath = "./storage"
	}
	root, err := os.OpenRoot(rootPath)
	if err != nil {
		return nil, visionLocalReadError(err)
	}
	defer root.Close()
	// 逐段 Lstat 检查中间目录与最终文件，拦截任意软链或类型不符的节点。
	parts := strings.Split(key, "/")
	for i := range parts {
		info, err := root.Lstat(filepath.Join(parts[:i+1]...))
		if err != nil {
			return nil, visionLocalReadError(err)
		}
		if info.Mode()&os.ModeSymlink != 0 || (i < len(parts)-1 && !info.IsDir()) || (i == len(parts)-1 && !info.Mode().IsRegular()) {
			return nil, errVisionImageMissing
		}
	}
	file, err := root.Open(filepath.FromSlash(key))
	if err != nil {
		return nil, visionLocalReadError(err)
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, visionLocalReadError(err)
	}
	if !info.Mode().IsRegular() || info.Size() != size {
		return nil, errVisionImageMissing
	}
	return readVisionImageBytes(ctx, file, size)
}

// visionLocalReadError 将本地文件系统不存在映射为媒体缺失错误，其余 IO 错误归为服务不可用。
func visionLocalReadError(err error) error {
	if errors.Is(err, os.ErrNotExist) {
		return errVisionImageMissing
	}
	return errVisionUnavailable
}

// readVisionImageBytes 在上下文取消感知包装器上最多读取 size+1 字节，
// 多读 1 字节供上层准确识别实际体积超过声明值的异常文件。
func readVisionImageBytes(ctx context.Context, reader io.Reader, size int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(mediaContextReader{ctx: ctx, source: reader}, size+1))
	if errors.Is(err, io.ErrUnexpectedEOF) {
		return nil, errVisionImageMissing
	}
	if err != nil {
		return nil, errVisionUnavailable
	}
	return data, nil
}
