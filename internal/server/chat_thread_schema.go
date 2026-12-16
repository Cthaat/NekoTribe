// 文件职责：管理频道话题（B22 chat-threads）的特性开关、时区偏移校验、Schema Catalog 哈希加载与就绪检查。
// 核心流程：从环境变量读取读写开关、消息/成员入群时间偏移及入群基线认证 -> 加载并校验内嵌或外部 B22 Schema Catalog ->
// 在读写话题或跨源搜索前由 readyChatThread 统一把关，任一前置条件未满足时 fail-closed 返回 errChatThreadUnavailable。
// 上下游交互：被服务启动配置、chat_thread_repository.go、chat_thread_viewer.go、chat_message_send.go 及全局搜索共同依赖。
package server

import (
	"context"
	"regexp"
	"strconv"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

const (
	// chatThreadCatalogSHA 与 chatThreadCatalogUnifiedSHA 为受信任的 B22 话题 schema 目录文件（独立版/统一版）的 SHA-256 摘要。
	chatThreadCatalogSHA        = "d9903011e1fe379bd0745c8f6b5feececdff2b90aa2895dad6df62839fe9a368"
	chatThreadCatalogUnifiedSHA = "afe77163ff3829ca1a4f625df472b600cb29f49c35a0a9d8d94e27a9917afd5b"
)

// chatThreadConfig 保存频道话题能力的特性开关、已校验的 schema 目录，以及 Oracle 无时区时间列的偏移与入群时间基线状态。
type chatThreadConfig struct {
	enabled, writeEnabled           bool
	catalog                         *schemaCatalog
	messageOffset, membershipOffset string
	effectiveJoinVerified           bool
}

// loadChatThreadConfig 解析话题相关环境变量；当话题读/写开关启用或全局搜索依赖频道分支时加载并验签 B22 Schema Catalog。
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

// chatThreadOffset 匹配 ±HH:MM 格式的固定 UTC 偏移量字符串。
var chatThreadOffset = regexp.MustCompile(`^[+-][0-9]{2}:[0-5][0-9]$`)

// validChatThreadOffset 校验偏移量语法并限制范围在国际标准时区区间 [-12:00, +14:00] 内，防止 Oracle FROM_TZ 报错。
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

// readyChatThread 在执行话题读/写或全局频道搜索前验证四项就绪条件：
// 入群时间基线已认证、消息与成员时间偏移均合法，且数据库实际对象与 B22 chat-threads 目录一致。
func readyChatThread(ctx context.Context, q schemaQueryer, cfg chatThreadConfig) error {
	if !cfg.effectiveJoinVerified || !validChatThreadOffset(cfg.messageOffset) || !validChatThreadOffset(cfg.membershipOffset) ||
		readyB22Catalog(ctx, q, cfg.catalog, "chat-threads") != nil {
		return errChatThreadUnavailable
	}
	return nil
}
