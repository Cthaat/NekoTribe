package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"os"
	"regexp"
	"strconv"
)

const chatThreadCatalogSHA = "d4dee579d6bb96d7f23aebffc52151dd48183c0d5a57f9d683a59938498dbe94"

type chatThreadConfig struct {
	enabled                         bool
	catalog                         *schemaCatalog
	messageOffset, membershipOffset string
	effectiveJoinVerified           bool
}

func loadChatThreadConfig(lookup func(string) (string, bool), usedBySearch bool) chatThreadConfig {
	flag, _ := lookup("NEKOTRIBE_CHAT_THREADS")
	if flag != "1" && !usedBySearch {
		return chatThreadConfig{}
	}
	path, _ := lookup("NEKOTRIBE_CHAT_THREADS_CATALOG")
	messageOffset, _ := lookup("NEKOTRIBE_CHAT_THREAD_MESSAGE_OFFSET")
	membershipOffset, _ := lookup("NEKOTRIBE_CHAT_THREAD_MEMBERSHIP_OFFSET")
	joinBasis, _ := lookup("NEKOTRIBE_CHAT_THREAD_JOIN_BASIS")
	cfg := chatThreadConfig{enabled: flag == "1", messageOffset: messageOffset, membershipOffset: membershipOffset,
		effectiveJoinVerified: joinBasis == "verified-effective-joined-at"}
	if path == "" {
		return cfg
	}
	raw, err := os.ReadFile(path)
	sum := sha256.Sum256(raw)
	var catalog schemaCatalog
	if err == nil && hex.EncodeToString(sum[:]) == chatThreadCatalogSHA && json.Unmarshal(raw, &catalog) == nil {
		cfg.catalog = &catalog
	}
	return cfg
}

var chatThreadOffset = regexp.MustCompile(`^[+-][0-9]{2}:[0-5][0-9]$`)

func validChatThreadOffset(value string) bool {
	if !chatThreadOffset.MatchString(value) {
		return false
	}
	hours, _ := strconv.Atoi(value[1:3])
	minutes, _ := strconv.Atoi(value[4:6])
	offset := hours*60 + minutes
	if value[0] == '-' {
		offset = -offset
	}
	return offset >= -12*60 && offset <= 14*60
}

const chatThreadLedgerSQL = `SELECT step_id,checksum FROM n_schema_migrations
WHERE step_id IN ('b22-chat-thread-root','b22-chat-thread-roster')`

func readyChatThread(ctx context.Context, q schemaQueryer, cfg chatThreadConfig) error {
	if cfg.catalog == nil || !cfg.effectiveJoinVerified ||
		!validChatThreadOffset(cfg.messageOffset) || !validChatThreadOffset(cfg.membershipOffset) ||
		validateFeatureSchema(ctx, q, *cfg.catalog, "chat-threads") != nil {
		return errChatThreadUnavailable
	}
	ledger, err := schemaRows(ctx, q, `SELECT table_name AS NAME FROM user_tables WHERE table_name = :name`,
		sql.Named("name", cfg.catalog.Ledger.Table))
	if err != nil || len(ledger) != 1 {
		return errChatThreadUnavailable
	}
	steps, err := schemaRows(ctx, q, chatThreadLedgerSQL)
	if err != nil || len(steps) != len(cfg.catalog.Feature.Steps) {
		return errChatThreadUnavailable
	}
	for _, step := range steps {
		id := schemaText(step["STEP_ID"])
		if checksum := cfg.catalog.MigrationChecksums[id]; checksum == "" || checksum != schemaText(step["CHECKSUM"]) {
			return errChatThreadUnavailable
		}
	}
	return nil
}
