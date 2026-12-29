package server

import (
	"net/http"
	"strings"
)

// Set defaults before preflight and admission. Public OG and storage handlers
// can still select explicit cache policies, and OAuth can tighten referrers.
func setSecurityHeaders(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	if h.Get("Referrer-Policy") == "" {
		h.Set("Referrer-Policy", "same-origin")
	}
	path := r.URL.EscapedPath()
	if (path == "/api/v2" || strings.HasPrefix(path, "/api/v2/")) && h.Get("Cache-Control") == "" {
		h.Set("Cache-Control", "private, no-store")
	}
}
