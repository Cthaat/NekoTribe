package server

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"
)

type replayFixture struct {
	*multipartFixtureStore
	claim, asset error
	reads        int
}

func (s *replayFixture) takeUpload(_ context.Context, id string, owner int64, p []partReceipt, _ LocalStorageConfig) (uploadSession, error) {
	s.calls++
	return uploadSession{ID: id, Owner: owner, MediaID: 18, State: "complete", Fingerprint: receiptFingerprint(p)}, s.claim
}
func (s *replayFixture) replayUpload(context.Context, uploadSession, StorageURLPolicy) (PostMedia, error) {
	s.reads++
	return PostMedia{MediaID: 18}, s.asset
}
func (s *replayFixture) renewUpload(context.Context, uploadSession) error {
	panic("replay renewed lease")
}
func (s *replayFixture) updateUpload(context.Context, uploadSession, string) error {
	panic("replay mutated state")
}
func (s *replayFixture) commitUpload(context.Context, uploadSession, mediaUploadInput, StorageURLPolicy) (PostMedia, error) {
	panic("replay recreated asset")
}
func TestCompletedUploadRouteReplaysWithoutProvider(t *testing.T) {
	codec, tokens := fixture(t)
	for _, tc := range []struct {
		name          string
		claim, asset  error
		status, reads int
	}{{"identical", nil, nil, 200, 1}, {"deleted", nil, claimError(404), 404, 1}, {"foreign", claimError(404), nil, 404, 0}, {"changed", claimError(409), nil, 409, 0}, {"store mismatch", claimError(503), nil, 503, 0}} {
		repo := &replayFixture{multipartFixtureStore: &multipartFixtureStore{memorySessions: store()}, claim: tc.claim, asset: tc.asset}
		h := NewHandlerWithConfig(codec, repo, CorsPolicy{}, RefreshConfig{LocalStorage: LocalStorageConfig{mediaDraft: true}})
		req := httptest.NewRequest("POST", "/api/v2/media/uploads/00000000-0000-4000-8000-000000000001/complete", strings.NewReader(`{"parts":[{"part_number":1,"etag":"\"x\""}]}`))
		req.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
		req.Header.Set("Content-Type", "application/json")
		res := httptest.NewRecorder()
		h.ServeHTTP(res, req)
		if res.Code != tc.status || repo.calls != 1 || repo.reads != tc.reads {
			t.Fatal(tc.name, res.Code, repo.calls, repo.reads)
		}
	}
}
