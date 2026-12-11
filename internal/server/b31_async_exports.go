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

const b31ExportTTL = 24 * time.Hour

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

func (s *b31SocialState) expireExportIfNeeded(job *b31ExportJob, now time.Time) {
	if !now.Before(job.expiresAtTime) || job.Status == "expired" {
		job.Status = "expired"
		job.payload = nil
		job.ArtifactBytes = nil
	}
}

func (s *b31SocialState) createExportJob(userID int64, format string, deferReady bool, now time.Time) (*b31ExportJob, int, string) {
	if format != "json" && format != "markdown" && format != "zip" {
		return nil, 42201, "导出格式仅支持 json、markdown 或 zip"
	}
	s.mu.Lock()
	defer s.mu.Unlock()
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
