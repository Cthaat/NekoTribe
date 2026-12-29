package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

const callHistoryPath = "/api/v2/calls/history"

type callHistoryConfig struct {
	recordingBasis               string
	read, record, recordExplicit bool
	catalog                      *schemaCatalog
}

func loadCallHistory(lookup func(string) (string, bool)) (callHistoryConfig, error) {
	read, _ := lookup("NEKOTRIBE_CALL_HISTORY")
	record, set := lookup("NEKOTRIBE_CALL_HISTORY_RECORD")
	if set && record != "0" && record != "1" {
		return callHistoryConfig{}, errors.New("NEKOTRIBE_CALL_HISTORY_RECORD must be unset, 0 or 1")
	}
	path, _ := lookup("NEKOTRIBE_CALL_HISTORY_CATALOG")
	basis, _ := lookup("NEKOTRIBE_CALL_HISTORY_SOURCE")
	cfg := callHistoryConfig{read: read != "0", record: record != "0", recordExplicit: record == "1", recordingBasis: basis}
	if cfg.read || cfg.record {
		cfg.catalog = loadB22Catalog(path, contracts.CallHistorySchemaCatalog, callHistoryCatalogSHA, callHistoryCatalogUnifiedSHA)
	}
	return cfg, nil
}

type callHistoryCursor struct {
	At string `json:"before_at"`
	ID string `json:"before_call_id"`
}

type callHistoryPage struct {
	limit  int64
	before callHistoryCursor
}

func parseCallHistoryPage(raw string) (callHistoryPage, bool) {
	page := callHistoryPage{limit: 20}
	params, err := url.ParseQuery(raw)
	if err != nil {
		return page, false
	}
	for key, values := range params {
		if len(values) != 1 {
			return page, false
		}
		value := values[0]
		switch key {
		case "limit":
			n, ok := parseChatReadID(value)
			if !ok || n > 50 {
				return page, false
			}
			page.limit = n
		case "before_at":
			if !validChatReadCursorTime(value) {
				return page, false
			}
			page.before.At = value
		case "before_call_id":
			if !webRTCClientID.MatchString(value) {
				return page, false
			}
			page.before.ID = value
		default:
			return page, false
		}
	}
	return page, (page.before.At != "") == (page.before.ID != "")
}

type callHistoryEntry struct {
	ID           string  `json:"call_id"`
	Conversation int64   `json:"conversation_id"`
	Peer         int64   `json:"peer_id"`
	Direction    string  `json:"direction"`
	Mode         string  `json:"mode"`
	Outcome      string  `json:"outcome"`
	InvitedAt    string  `json:"invited_at"`
	AnsweredAt   *string `json:"answered_at"`
	EndedAt      string  `json:"ended_at"`
}

type callHistoryStore interface {
	ReadCallHistory(context.Context, int64, callHistoryPage, callHistoryConfig) ([]callHistoryEntry, error)
}

func callHistoryRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, cfg RefreshConfig) bool {
	if !cfg.callHistory.read || r.Method != http.MethodGet || r.URL.EscapedPath() != callHistoryPath {
		return false
	}
	w = chatReadResponseWriter{w, callHistoryPath}
	viewer, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	page, ok := parseCallHistoryPage(r.URL.RawQuery)
	if !ok {
		respond(w, 400, 40001, "通话记录分页参数错误", nil)
		return true
	}
	store, ok := repository.(callHistoryStore)
	if !ok {
		respond(w, 503, 50301, "通话记录暂不可用", nil)
		return true
	}
	hits, err := store.ReadCallHistory(r.Context(), viewer, page, cfg.callHistory)
	if err != nil {
		respond(w, 503, 50301, "通话记录暂不可用", nil)
		return true
	}
	var next *callHistoryCursor
	if int64(len(hits)) > page.limit {
		hits = hits[:page.limit]
		last := hits[len(hits)-1]
		next = &callHistoryCursor{At: last.EndedAt, ID: last.ID}
	}
	if hits == nil {
		hits = []callHistoryEntry{}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"code": 200, "message": "success", "data": hits,
		"meta": map[string]any{"has_next": next != nil, "next_before": next},
	})
	return true
}
