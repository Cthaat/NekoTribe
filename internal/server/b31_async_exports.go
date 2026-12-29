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
	ID            string  `json:"id"`
	UserID        int64   `json:"userId"`
	Format        string  `json:"format"`
	Status        string  `json:"status"`
	CreatedAt     string  `json:"createdAt"`
	ExpiresAt     string  `json:"expiresAt"`
	ArtifactBytes *int    `json:"artifactBytes"`
	ErrorCode     *string `json:"errorCode"`
	FailedAt      *string `json:"failedAt"`
	expiresAtTime time.Time
	payload       []byte
	contentType   string
}

func b31BuildExportPayload(userID int64, format, createdAt string, snapshot accountExport) ([]byte, string, error) {
	if snapshot.Posts == nil || snapshot.Bookmarks == nil {
		return nil, "", fmt.Errorf("incomplete account snapshot")
	}
	manifest := map[string]interface{}{
		"userId": userID, "format": format, "exportedAt": createdAt, "version": "b31-export-v1",
		"postsCount": len(snapshot.Posts), "bookmarksCount": len(snapshot.Bookmarks),
	}
	profile := map[string]int64{"userId": userID}
	switch format {
	case "json":
		raw, err := json.MarshalIndent(map[string]interface{}{
			"manifest": manifest, "profile": profile, "posts": snapshot.Posts, "bookmarks": snapshot.Bookmarks,
		}, "", "  ")
		return raw, "application/json; charset=utf-8", err
	case "markdown":
		header := fmt.Sprintf("# NekoTribe Export\n\n- User ID: %d\n- Exported At: %s\n- Posts: %d\n- Bookmarks: %d\n\n",
			userID, createdAt, len(snapshot.Posts), len(snapshot.Bookmarks))
		body := snapshot.markdownBody()
		return []byte(header + body), "text/markdown; charset=utf-8", nil
	case "zip":
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		for _, entry := range []struct {
			name string
			data interface{}
		}{
			{"manifest.json", manifest}, {"profile.json", profile},
			{"posts.json", snapshot.Posts}, {"bookmarks.json", snapshot.Bookmarks},
		} {
			f, err := zw.Create(entry.name)
			if err != nil {
				return nil, "", err
			}
			if err := json.NewEncoder(f).Encode(entry.data); err != nil {
				return nil, "", err
			}
		}
		if err := zw.Close(); err != nil {
			return nil, "", err
		}
		return buf.Bytes(), "application/zip", nil
	default:
		return nil, "", fmt.Errorf("unsupported account export format")
	}
}

func (s *b31SocialState) expireExportIfNeeded(job *b31ExportJob, now time.Time) {
	if !now.Before(job.expiresAtTime) || job.Status == "expired" {
		job.Status = "expired"
		job.payload = nil
		job.ArtifactBytes = nil
		job.ErrorCode, job.FailedAt = nil, nil
	}
}

// Caller holds s.mu. Compare expiry times because each job has the same TTL.
func (s *b31SocialState) latestExport(user int64, now time.Time) *b31ExportJob {
	var latest *b31ExportJob
	active := func(j *b31ExportJob) bool { return j.Status == "pending" || j.Status == "running" }
	for _, j := range s.exports {
		if j.UserID != user || !now.Before(j.expiresAtTime) || (!active(j) && j.Status != "ready" && j.Status != "failed") {
			continue
		}
		if latest == nil || active(j) && !active(latest) {
			latest = j
			continue
		}
		newer := j.expiresAtTime.After(latest.expiresAtTime) || j.expiresAtTime.Equal(latest.expiresAtTime) && j.ID > latest.ID
		if active(j) == active(latest) && newer {
			latest = j
		}
	}
	return latest
}

func (s *b31SocialState) createExportJob(userID int64, format string, deferReady bool, now time.Time, snapshot accountExport) (*b31ExportJob, int, string) {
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
		payload, ct, err := b31BuildExportPayload(userID, format, createdAt, snapshot)
		if err != nil {
			return nil, 50301, "导出服务暂不可用"
		}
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
		if format != "json" && format != "markdown" && format != "zip" {
			respond(w, 422, 42201, "导出格式仅支持 json、markdown 或 zip", nil)
			return true
		}
		store, ok := repository.(accountResourceStore)
		if !ok {
			respond(w, 503, 50301, "导出服务暂不可用", nil)
			return true
		}
		snapshot, err := store.AccountExport(r.Context(), user)
		if err != nil {
			respond(w, 503, 50301, "导出服务暂不可用", nil)
			return true
		}
		job, code, msg := s.createExportJob(user, format, false, time.Now().UTC(), snapshot)
		if code == 50301 {
			respond(w, 503, code, msg, nil)
			return true
		}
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
		job := s.exports[id]
		if id == "latest" {
			job = s.latestExport(user, time.Now().UTC())
		}
		if job == nil || job.UserID != user {
			respond(w, 404, 40401, "导出任务不存在", nil)
			return true
		}
		s.expireExportIfNeeded(job, time.Now().UTC())
		copyJob := *job
		copyJob.payload = nil
		if copyJob.Status != "failed" {
			copyJob.ErrorCode, copyJob.FailedAt = nil, nil
		} else if copyJob.ErrorCode != nil && *copyJob.ErrorCode != exportFailedCode {
			copyJob.ErrorCode = nil
		}
		respond(w, 200, 200, "success", copyJob)
		return true
	}
	return false
}
