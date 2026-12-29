package server

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"log/slog"
	"net/http"
	"regexp"
)

const traceparentHeader = "traceparent"

var traceparentV00 = regexp.MustCompile(`^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$`)

type traceContextKey struct{}

type requestTrace struct {
	traceID, spanID string
}

func traceContextFrom(ctx context.Context) requestTrace {
	trace, _ := ctx.Value(traceContextKey{}).(requestTrace)
	return trace
}

func newTraceID(size int) string {
	var id [16]byte
	for {
		rand.Read(id[:size])
		if id != [16]byte{} {
			return hex.EncodeToString(id[:size])
		}
	}
}

func withRequestTrace(w http.ResponseWriter, r *http.Request) *http.Request {
	trace := requestTrace{spanID: newTraceID(8)}
	flags := "00"
	if values := r.Header.Values(traceparentHeader); len(values) == 1 {
		parent := values[0]
		if len(parent) == 55 && traceparentV00.MatchString(parent) &&
			parent[3:35] != "00000000000000000000000000000000" && parent[36:52] != "0000000000000000" {
			trace.traceID, flags = parent[3:35], parent[53:]
		}
	}
	if trace.traceID == "" {
		trace.traceID = newTraceID(16)
	}
	parent := "00-" + trace.traceID + "-" + trace.spanID + "-" + flags
	id := correlationID(r.Header)
	w.Header().Set(traceparentHeader, parent)
	w.Header().Set(observabilityPolicy.RequestIDHeader, id)

	// Forward only the normalized pair without mutating the caller's headers.
	r = r.WithContext(context.WithValue(r.Context(), traceContextKey{}, trace))
	r.Header = r.Header.Clone()
	r.Header.Set(traceparentHeader, parent)
	r.Header.Set(observabilityPolicy.RequestIDHeader, id)
	return r
}

// Both http.request.completed and ai.run pass their request context to slog.
type traceLogHandler struct{ slog.Handler }

func (h traceLogHandler) Handle(ctx context.Context, record slog.Record) error {
	if trace := traceContextFrom(ctx); trace.traceID != "" {
		record.AddAttrs(slog.String("trace_id", trace.traceID), slog.String("span_id", trace.spanID))
	}
	return h.Handler.Handle(ctx, record)
}
