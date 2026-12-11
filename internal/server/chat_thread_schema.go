package server

import (
	"context"
	"regexp"
	"strconv"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

const (
	chatThreadCatalogSHA        = "d9903011e1fe379bd0745c8f6b5feececdff2b90aa2895dad6df62839fe9a368"
	chatThreadCatalogUnifiedSHA = "afe77163ff3829ca1a4f625df472b600cb29f49c35a0a9d8d94e27a9917afd5b"
)

type chatThreadConfig struct {
	enabled, writeEnabled           bool
	catalog                         *schemaCatalog
	messageOffset, membershipOffset string
	effectiveJoinVerified           bool
}

func loadChatThreadConfig(lookup func(string) (string, bool), usedBySearch bool) chatThreadConfig {
	flag, _ := lookup("NEKOTRIBE_CHAT_THREADS")
	write, _ := lookup("NEKOTRIBE_CHAT_THREAD_WRITES")
	path, _ := lookup("NEKOTRIBE_CHAT_THREADS_CATALOG")
	messageOffset, _ := lookup("NEKOTRIBE_CHAT_THREAD_MESSAGE_OFFSET")
	membershipOffset, _ := lookup("NEKOTRIBE_CHAT_THREAD_MEMBERSHIP_OFFSET")
	joinBasis, _ := lookup("NEKOTRIBE_CHAT_THREAD_JOIN_BASIS")
	cfg := chatThreadConfig{enabled: flag != "0", writeEnabled: write != "0", messageOffset: messageOffset, membershipOffset: membershipOffset,
		effectiveJoinVerified: joinBasis == "verified-effective-joined-at"}
	if cfg.enabled || cfg.writeEnabled || usedBySearch {
		cfg.catalog = loadB22Catalog(path, contracts.ChatThreadsSchemaCatalog, chatThreadCatalogSHA, chatThreadCatalogUnifiedSHA)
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

func readyChatThread(ctx context.Context, q schemaQueryer, cfg chatThreadConfig) error {
	if !cfg.effectiveJoinVerified || !validChatThreadOffset(cfg.messageOffset) || !validChatThreadOffset(cfg.membershipOffset) ||
		readyB22Catalog(ctx, q, cfg.catalog, "chat-threads") != nil {
		return errChatThreadUnavailable
	}
	return nil
}
