// 本文件负责服务端媒体对象键生成、本地/S3 媒体对象安全发布以及数据库事务回滚时的精确对象清理。
// 上下游交互：由 media_upload.go 与 media_preview.go 调用 newMediaObjectKey 与 publishRouteMedia；
// 返回的 cleanup 回调仅在数据库事务确认回滚后调用，release 回调负责释放本地锚定文件句柄。
// 关键不变量：对象键完全由服务端随机 UUID 生成；本地发布通过 os.Root 暂存拷贝 + Link 硬链接拒绝覆盖与符号链接劫持，
// 回滚清理前核验目标文件与本次创建 inode 一致（os.SameFile）防止误删并发写入的新对象。
package server

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// errMediaStorage 表示媒体底层存储不可用或文件系统安全校验未通过。
var errMediaStorage = errors.New("media storage unavailable")

// newMediaObjectKey 按媒体分类、上传用户 ID、UTC 年月与随机 UUID 生成服务端受管对象键：
// posts/<bucket>/<user>/<YYYY>/<MM>/<uuid><ext>，并校验扩展名仅含小写字母数字且路径规范合法。
func newMediaObjectKey(user int64, mediaType, extension string, now time.Time) (string, error) {
	if user <= 0 {
		return "", errMediaStorage
	}
	bucket := ""
	switch mediaType {
	case "image", "gif":
		bucket = "images"
	case "video":
		bucket = "videos"
	case "audio":
		bucket = "audio"
	case "file":
		bucket = "files"
	default:
		return "", errMediaStorage
	}
	extension = strings.ToLower(extension)
	if len(extension) < 2 || len(extension) > 17 || extension[0] != '.' {
		return "", errMediaStorage
	}
	for _, c := range extension[1:] {
		if !(c >= 'a' && c <= 'z') && !(c >= '0' && c <= '9') {
			return "", errMediaStorage
		}
	}
	id, err := randomUUID()
	if err != nil {
		return "", errMediaStorage
	}
	now = now.UTC()
	key := fmt.Sprintf("posts/%s/%s/%04d/%02d/%s%s", bucket, strconv.FormatInt(user, 10), now.Year(), now.Month(), id, extension)
	if _, err := normalizeLocalFileKey(key); err != nil {
		return "", errMediaStorage
	}
	return key, nil
}

// mediaContextReader 为底层 io.Reader 注入上下文取消感知能力，确保大文件拷贝或哈希计算可及时中止。
type mediaContextReader struct {
	ctx    context.Context
	source io.Reader
}

// Read 在每次读取底层流前检查上下文是否已取消。
func (r mediaContextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.source.Read(p)
}

// A key is generated server-side, never from the client filename. The source is
// request-owned and stays available until the caller finishes its transaction.
// saveMediaObject 将请求暂存媒体发布至本地存储指定 key（不保留用于事务回滚的 inode 句柄）。
func saveMediaObject(ctx context.Context, m *mediaMultipart, config LocalStorageConfig, key string) error {
	return saveMediaObjectWithIdentity(ctx, m, config, key, nil)
}

// mediaObjectIdentity 锚定本次发布创建的本地文件打开句柄及其初始 FileInfo，
// 在事务完成前保持引用以防止 inode 被回收复用，并在回滚清理时核验删除目标身份一致。
type mediaObjectIdentity struct {
	file *os.File
	info os.FileInfo
}

// publishRouteMedia 将暂存媒体发布到配置的后端存储（S3 或本地文件系统），
// 并返回用于数据库事务失败回滚的 cleanup 回调与请求结束时释放资源的 release 回调。
func publishRouteMedia(ctx context.Context, media *mediaMultipart, config LocalStorageConfig, key, mime string) (cleanup func() error, release func(), err error) {
	if config.s3 != nil {
		if err := config.s3.put(ctx, media, key, mime); err != nil {
			return nil, nil, err
		}
		// 使用 context.WithoutCancel 保证即便 HTTP 请求上下文已取消，事务回滚仍能尽力删除孤立 S3 对象。
		return func() error { return config.s3.delete(context.WithoutCancel(ctx), key) }, func() {}, nil
	}
	var identity *mediaObjectIdentity
	if err := saveMediaObjectWithIdentity(ctx, media, config, key, &identity); err != nil {
		return nil, nil, err
	}
	return func() error { return cleanupPublishedMedia(media, key, identity) }, func() {
		if identity != nil && identity.file.Close() != nil {
			log.Print("media upload object handle close unavailable")
		}
	}, nil
}

// saveMediaObjectWithIdentity 将请求隔离目录中的选中文件安全发布至本地存储根目录下的 key 路径；
// 若 identity 非空，则在硬链接前打开并锚定暂存文件句柄，供后续回滚清理验证 inode 一致性。
func saveMediaObjectWithIdentity(ctx context.Context, m *mediaMultipart, config LocalStorageConfig, key string, identity **mediaObjectIdentity) error {
	if config.Unsupported || m == nil || m.closed || m.root == nil || m.temp == nil || m.request == nil || m.directory == "" {
		return errMediaStorage
	}
	key, err := normalizeLocalFileKey(key)
	if err != nil || !(strings.HasPrefix(key, "posts/") || strings.HasPrefix(key, "avatars/") || isPrivateStorageKey(key)) {
		return errMediaStorage
	}
	// 确认 multipart 解析时打开的 m.root 仍与当前配置的存储根目录指向同一文件系统对象。
	rootPath := config.Root
	if rootPath == "" {
		rootPath = "./storage"
	}
	configured, err := os.Stat(rootPath)
	if err != nil {
		return errMediaStorage
	}
	opened, err := m.root.Stat(".")
	if err != nil || !os.SameFile(configured, opened) {
		return errMediaStorage
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	source, err := m.OpenSelected()
	if err != nil {
		return errMediaStorage
	}
	defer source.Close()
	info, err := source.Stat()
	if err != nil || !info.Mode().IsRegular() || m.Selected.Size <= 0 || info.Size() != m.Selected.Size {
		return errMediaStorage
	}
	// 逐级创建目标父目录并 Lstat 拒绝符号链接，防止目录穿越或写向外部路径。
	parts := strings.Split(key, "/")
	for i := 0; i < len(parts)-1; i++ {
		name := filepath.Join(parts[:i+1]...)
		if err := m.root.Mkdir(name, 0755); err != nil && !errors.Is(err, os.ErrExist) {
			return errMediaStorage
		}
		info, err := m.root.Lstat(name)
		if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return errMediaStorage
		}
	}
	// 先在请求私有目录下独占创建 publish-<uuid> 暂存副本并设置 0644 权限，完成后再原子硬链接至目标路径。
	id, err := randomUUID()
	if err != nil {
		return errMediaStorage
	}
	stage := "publish-" + id
	destination, err := m.request.OpenFile(stage, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	m.files = append(m.files, stage)
	defer func() {
		if e := m.request.Remove(stage); e != nil && !errors.Is(e, os.ErrNotExist) {
			log.Print("media upload temporary cleanup unavailable")
		}
	}()
	created, statErr := destination.Stat()
	if statErr != nil {
		_ = destination.Close()
		return errMediaStorage
	}
	n, copyErr := io.CopyBuffer(destination, mediaContextReader{ctx: ctx, source: io.LimitReader(source, m.Selected.Size+1)}, make([]byte, 64<<10))
	modeErr := destination.Chmod(0644)
	closeErr := destination.Close()
	if copyErr != nil || modeErr != nil || closeErr != nil || n != m.Selected.Size || ctx.Err() != nil {
		return errMediaStorage
	}
	// Ensure path-based publication still refers to the private directory and
	// staged inode opened above. Root.Link fails rather than copying across
	// filesystems or overwriting an existing destination.
	for _, pair := range []struct {
		path string
		root *os.Root
	}{
		{"temp", m.temp}, {filepath.Join("temp", m.directory), m.request},
	} {
		current, e := m.root.Lstat(pair.path)
		opened, openErr := pair.root.Stat(".")
		if e != nil || openErr != nil || !current.IsDir() || current.Mode()&os.ModeSymlink != 0 || !os.SameFile(current, opened) {
			return errMediaStorage
		}
	}
	stagedPath := filepath.Join("temp", m.directory, stage)
	current, err := m.root.Lstat(stagedPath)
	if err != nil || !current.Mode().IsRegular() || !os.SameFile(created, current) {
		return errMediaStorage
	}
	if err := ctx.Err(); err != nil {
		return errMediaStorage
	}
	// 若需要回滚清理，在硬链接前打开并校验该暂存文件句柄，确保在发布后持续持有该 inode 引用。
	var pinned *os.File
	if identity != nil {
		pinned, err = m.request.Open(stage)
		if err != nil {
			return errMediaStorage
		}
		pinnedInfo, statErr := pinned.Stat()
		if statErr != nil || !os.SameFile(created, pinnedInfo) {
			_ = pinned.Close()
			return errMediaStorage
		}
	}
	if err := m.root.Link(stagedPath, filepath.FromSlash(key)); err != nil {
		if pinned != nil {
			_ = pinned.Close()
		}
		return err
	}
	if identity != nil {
		*identity = &mediaObjectIdentity{file: pinned, info: created}
	}
	return nil
}

// Remove only the inode created by this request after a confirmed rollback.
// cleanupPublishedMedia 在数据库事务确认回滚后移除本次刚发布的本地文件：
// 沿路径逐级 Lstat 拒绝符号链接，并校验末级文件与 identity.info 为同一 inode 后再调用 Remove。
func cleanupPublishedMedia(m *mediaMultipart, key string, identity *mediaObjectIdentity) error {
	if m == nil || m.closed || m.root == nil || identity == nil || identity.file == nil || identity.info == nil {
		return errMediaStorage
	}
	key, err := normalizeLocalFileKey(key)
	if err != nil || !(strings.HasPrefix(key, "posts/") || strings.HasPrefix(key, "avatars/") || isPrivateStorageKey(key)) {
		return errMediaStorage
	}
	parts := strings.Split(key, "/")
	for i := range parts {
		current, err := m.root.Lstat(filepath.Join(parts[:i+1]...))
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return errMediaStorage
		}
		if current.Mode()&os.ModeSymlink != 0 || (i < len(parts)-1 && !current.IsDir()) {
			return errMediaStorage
		}
		if i == len(parts)-1 && (!current.Mode().IsRegular() || !os.SameFile(identity.info, current)) {
			return errMediaStorage
		}
	}
	if err := m.root.Remove(filepath.FromSlash(key)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return errMediaStorage
	}
	return nil
}
