package server

import (
	"encoding/json"
	"net/http"
)

type bookmarkJSONWriter struct {
	http.ResponseWriter
	path string
}

func (w bookmarkJSONWriter) writeError(status, code int, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "private, no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": true, "url": w.path, "statusCode": status, "statusMessage": message, "message": message,
		"data": map[string]any{"code": code, "message": message, "data": nil, "meta": nil},
	})
}
