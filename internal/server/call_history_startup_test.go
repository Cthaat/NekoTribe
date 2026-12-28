package server

import (
	"context"
	"testing"
)

func TestCallHistoryDefaultStartupDoesNotFailWithoutVerifiedBasis(t *testing.T) {
	lookup := func(string) (string, bool) { return "", false }
	cfg, err := loadCallHistory(lookup)
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.read || !cfg.record || cfg.recordExplicit {
		t.Fatalf("unexpected default call history config: %+v", cfg)
	}
	h := &LocalPresenceEvents{}
	if err := h.ConfigureCallHistory(context.Background(), OracleSessions{}, RefreshConfig{callHistory: cfg}); err != nil {
		t.Fatalf("expected default startup to stay ready without verified basis, got: %v", err)
	}
	if h.callHistory != nil {
		t.Fatal("expected durable recorder to remain nil without verified basis")
	}

	explicit, err := loadCallHistory(func(k string) (string, bool) {
		if k == "NEKOTRIBE_CALL_HISTORY_RECORD" {
			return "1", true
		}
		return "", false
	})
	if err != nil || !explicit.recordExplicit {
		t.Fatal("expected recordExplicit when NEKOTRIBE_CALL_HISTORY_RECORD=1")
	}
	if err := h.ConfigureCallHistory(context.Background(), OracleSessions{}, RefreshConfig{callHistory: explicit}); err == nil {
		t.Fatal("expected explicit NEKOTRIBE_CALL_HISTORY_RECORD=1 without basis to fail closed")
	}
}

func TestCallHistoryRecordRejectsInvalidEnvironment(t *testing.T) {
	for _, value := range []string{"", "true", " 1", "2", "-1"} {
		env := validEnv()
		env["NEKOTRIBE_CALL_HISTORY_RECORD"] = value
		if _, err := LoadConfig(func(key string) (string, bool) {
			v, ok := env[key]
			return v, ok
		}); err == nil {
			t.Fatalf("expected invalid recording option %q to fail startup", value)
		}
	}
}

type callRecorderClient struct {
	redisEventClient
	webRTCRedisClient
}

func TestCallHistoryRecordingRequiresFreshPreflight(t *testing.T) {
	client := &callRecorderClient{}
	publisher := &UserEventPublisher{client: client}
	h := &LocalPresenceEvents{publisher: publisher}
	cfg, err := loadCallHistory(func(key string) (string, bool) {
		switch key {
		case "NEKOTRIBE_CALL_HISTORY_RECORD":
			return "1", true
		case "NEKOTRIBE_CALL_HISTORY_SOURCE":
			return "verified-r2-isolated-no-reuse", true
		}
		return "", false
	})
	if err != nil {
		t.Fatal(err)
	}
	checked := 0
	ready := func() error {
		checked++
		return nil
	}
	if err := h.configureCallRecorder(cfg, ready); err != nil || checked != 1 || h.callHistory == nil || h.callHistory.client != client {
		t.Fatal("verified source, client and schema should enable the recorder")
	}
	if err := h.ConfigureCallHistory(context.Background(), OracleSessions{}, RefreshConfig{callHistory: cfg}); err == nil || h.callHistory != nil {
		t.Fatal("missing database must revoke the previous recorder")
	}
	for _, tc := range []struct {
		name      string
		publisher *UserEventPublisher
		basis     string
		explicit  bool
		wantErr   bool
	}{
		{"explicit missing publisher", nil, cfg.recordingBasis, true, true},
		{"implicit missing publisher", nil, cfg.recordingBasis, false, false},
		{"explicit wrong source", publisher, "unverified", true, true},
		{"implicit wrong source", publisher, "unverified", false, false},
		{"unsupported client", &UserEventPublisher{}, cfg.recordingBasis, false, true},
	} {
		h.publisher = tc.publisher
		h.callHistory = &durableWebRTCStore{client: client}
		candidate := cfg
		candidate.recordExplicit, candidate.recordingBasis = tc.explicit, tc.basis
		if err := h.configureCallRecorder(candidate, ready); (err != nil) != tc.wantErr || h.callHistory != nil || checked != 1 {
			t.Fatalf("%s: unexpected recorder or result: %v", tc.name, err)
		}
	}
	off, err := loadCallHistory(func(key string) (string, bool) {
		if key == "NEKOTRIBE_CALL_HISTORY_RECORD" {
			return "0", true
		}
		return "", false
	})
	if err != nil || off.record || off.recordExplicit {
		t.Fatal("0 should explicitly disable recording")
	}
	h.publisher, h.callHistory = publisher, &durableWebRTCStore{client: client}
	if err := h.configureCallRecorder(off, ready); err != nil || h.callHistory != nil || checked != 1 {
		t.Fatal("disabled recording must clear prior state and skip schema checks")
	}
}
