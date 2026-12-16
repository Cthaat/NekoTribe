// b31_async_exports.go 实现 B3.1 账号数据异步导出的内存状态管理与 HTTP 路由：
// 支持按 json/markdown/zip 格式打包导出制品、单用户并发任务互斥、24 小时 TTL 懒过期回收，
// 以及导出任务创建、状态查询与归属校验后的制品下载接口。
package server

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// b31ExportTTL 定义单次导出制品在内存中的最大保留有效期。
const b31ExportTTL = 24 * time.Hour

// b31ExportJob 表示一条账号导出任务记录；payload 与 contentType 仅存内部不参与状态接口序列化。
type b31ExportJob struct {
	ID            string `json:"id"`
	UserID        int64  `json:"userId"`
	Format        string `json:"format"`
	Status        string `json:"status"`
	CreatedAt     string `json:"createdAt"`
	ExpiresAt     string `json:"expiresAt"`
	ArtifactBytes *int   `json:"artifactBytes"`
	expiresAtTime time.Time
	payload       []byte
	contentType   string
}

// b31BuildExportPayload 按指定导出格式构建内存制品字节流与对应的 Content-Type。
func b31BuildExportPayload(userID int64, format, createdAt string) ([]byte, string) {
	manifest := map[string]interface{}{"userId": userID, "format": format, "exportedAt": createdAt, "version": "b31-export-v1"}
	profile := map[string]interface{}{"userId": userID}
	switch format {
	case "json":
		raw, _ := json.MarshalIndent(map[string]interface{}{"manifest": manifest, "profile": profile, "posts": []interface{}{}}, "", "  ")
		return raw, "application/json; charset=utf-8"
	case "markdown":
		return []byte(fmt.Sprintf("# NekoTribe Export\n\n- User ID: %d\n- Exported At: %s\n", userID, createdAt)), "text/markdown; charset=utf-8"
	default:
		// zip 格式将 manifest、profile 与 posts 分别写入压缩包条目。
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		mBytes, _ := json.MarshalIndent(manifest, "", "  ")
		pBytes, _ := json.MarshalIndent(profile, "", "  ")
		for name, content := range map[string][]byte{"manifest.json": mBytes, "profile.json": pBytes, "posts.json": []byte("[]\n")} {
			f, _ := zw.Create(name)
			_, _ = f.Write(content)
		}
		_ = zw.Close()
		return buf.Bytes(), "application/zip"
	}
}

// expireExportIfNeeded 对到期任务执行懒清理：置状态为 expired 并释放内存中缓存的制品字节。
func (s *b31SocialState) expireExportIfNeeded(job *b31ExportJob, now time.Time) {
	if !now.Before(job.expiresAtTime) || job.Status == "expired" {
		job.Status = "expired"
		job.payload = nil
		job.ArtifactBytes = nil
	}
}

// createExportJob 为用户创建新的导出任务：
// 校验格式白名单并在持锁状态下检查同用户是否存在未过期的进行中任务（冲突返回 40901）；
// deferReady 为 false 时立即生成制品并标记 ready，返回剥离 payload 的任务副本。
func (s *b31SocialState) createExportJob(userID int64, format string, deferReady bool, now time.Time) (*b31ExportJob, int, string) {
	if format != "json" && format != "markdown" && format != "zip" {
		return nil, 42201, "导出格式仅支持 json、markdown 或 zip"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	// 扫描当前用户既有任务，顺带触发懒过期并阻止重复并发提交。
	for _, existing := range s.exports {
		if existing.UserID != userID {
			continue
		}
		s.expireExportIfNeeded(existing, now)
		if existing.Status == "pending" || existing.Status == "running" {
			return nil, 40901, "已有进行中的导出任务"
		}
	}
	createdAt := now.UTC().Format(time.RFC3339Nano)
	expTime := now.UTC().Add(b31ExportTTL)
	job := &b31ExportJob{
		ID:            b31NewID(),
		UserID:        userID,
		Format:        format,
		Status:        "pending",
		CreatedAt:     createdAt,
		ExpiresAt:     expTime.Format(time.RFC3339Nano),
		expiresAtTime: expTime,
		contentType:   "application/octet-stream",
	}
	if !deferReady {
		payload, ct := b31BuildExportPayload(userID, format, createdAt)
		n := len(payload)
		job.Status = "ready"
		job.payload = payload
		job.contentType = ct
		job.ArtifactBytes = &n
	}
	s.exports[job.ID] = job
	copyJob := *job
	copyJob.payload = nil
	return &copyJob, 0, ""
}

// handleExportsRoute 处理 `/api/v2/account/exports` 系列路由，返回 true 表示已匹配并完成响应：
// 支持 POST 创建导出任务、GET .../download 下载就绪制品（过期返回 410、未就绪返回 409）及 GET .../{id} 查询任务状态。
func (s *b31SocialState) handleExportsRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository) bool {
	if !b31Enabled() || s == nil {
		return false
	}
	p := r.URL.EscapedPath()
	switch {
	case p == "/api/v2/account/exports" && r.Method == http.MethodPost:
		user, ok := interactionActor(w, r, codec, repository)
		if !ok {
			return true
		}
		body, ok := readLoginBody(r)
		if !ok {
			respond(w, 422, 42201, "请求体必须是 JSON 对象", nil)
			return true
		}
		format, _ := body["format"].(string)
		job, code, msg := s.createExportJob(user, format, false, time.Now().UTC())
		if code == 40901 {
			respond(w, 409, code, msg, nil)
			return true
		}
		if code != 0 {
			respond(w, 422, code, msg, nil)
			return true
		}
		respond(w, 200, 200, "success", job)
		return true

	case strings.HasPrefix(p, "/api/v2/account/exports/") && strings.HasSuffix(p, "/download") && r.Method == http.MethodGet:
		id := strings.TrimSuffix(strings.TrimPrefix(p, "/api/v2/account/exports/"), "/download")
		if id == "" || strings.Contains(id, "/") {
			return false
		}
		user, ok := interactionActor(w, r, codec, repository)
		if !ok {
			return true
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		job, exists := s.exports[id]
		// 仅允许任务所有者访问，非本人访问按 404 处理以避免泄露任务 ID。
		if !exists || job.UserID != user {
			respond(w, 404, 40401, "导出任务不存在", nil)
			return true
		}
		s.expireExportIfNeeded(job, time.Now().UTC())
		if job.Status == "expired" {
			respond(w, 410, 41001, "导出链接已过期并清理", nil)
			return true
		}
		if job.Status != "ready" {
			respond(w, 409, 40901, "导出任务尚未就绪", nil)
			return true
		}
		w.Header().Set("Content-Type", job.contentType)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(job.payload)
		return true

	case strings.HasPrefix(p, "/api/v2/account/exports/") && r.Method == http.MethodGet:
		id := strings.TrimPrefix(p, "/api/v2/account/exports/")
		if id == "" || strings.Contains(id, "/") {
			return false
		}
		user, ok := interactionActor(w, r, codec, repository)
		if !ok {
			return true
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		job, exists := s.exports[id]
		if !exists || job.UserID != user {
			respond(w, 404, 40401, "导出任务不存在", nil)
			return true
		}
		s.expireExportIfNeeded(job, time.Now().UTC())
		copyJob := *job
		copyJob.payload = nil
		respond(w, 200, 200, "success", copyJob)
		return true
	}
	return false
}
