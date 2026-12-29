package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"os"
	"unicode/utf8"
)

const (
	chatForwardMaxDepth = 3
	chatForwardMaxBytes = 4000
)

// ChatForwardEndpoint names exactly one channel or direct conversation.
type ChatForwardEndpoint struct {
	ChannelID, ConversationID int64
}

func (e ChatForwardEndpoint) valid() bool {
	return usableChatReadID(e.ChannelID) && e.ConversationID == 0 ||
		usableChatReadID(e.ConversationID) && e.ChannelID == 0
}

// ChatForwardRequest uses the authenticated sender, never a body-supplied identity.
type ChatForwardRequest struct {
	SenderID, SourceMessageID int64
	Source, Target            ChatForwardEndpoint
}

type ChatForwardSourceState uint8

const (
	ChatForwardVisible ChatForwardSourceState = iota + 1
	ChatForwardDeleted
	ChatForwardRecalled
)

// ChatForwardSnapshot contains server-side facts only. Membership includes
// active direct participants. Blocks cover both the source and destination.
// Payload is the source text in UTF-8. No attachment or author data is copied.
type ChatForwardSnapshot struct {
	Request                            ChatForwardRequest
	State                              ChatForwardSourceState
	SourceGroupID, TargetGroupID       int64
	SourceMember, CanRead, ReadRevoked bool
	TargetMember, CanSend              bool
	SenderBlocksPeer, PeerBlocksSender bool
	TargetAudienceCanReadSource        bool
	Depth                              int
	Payload                            []byte `json:"-"`
}

// ChatForwardLookup must load current permissions, ancestry and source state
// under the same transaction as the eventual write. Missing rows use sql.ErrNoRows.
type ChatForwardLookup func(context.Context, ChatForwardRequest) (ChatForwardSnapshot, error)

// ChatForwardCopy is the entire public projection. An opaque copy ID does not
// grant access to the original message or its attachments.
type ChatForwardCopy struct {
	CopyID          string `json:"copy_id,omitempty"`
	SourceMessageID int64  `json:"source_message_id,omitempty"`
	SourceDeleted   bool   `json:"source_deleted,omitempty"`
}

// ForDisplay reprojects a stored copy after checking current source visibility.
// Unknown or inaccessible sources get the same placeholder as a recalled one.
func (c ChatForwardCopy) ForDisplay(state ChatForwardSourceState) ChatForwardCopy {
	if c.SourceDeleted || state != ChatForwardVisible {
		return ChatForwardCopy{SourceDeleted: true}
	}
	return c
}

type ChatForwardDecision struct {
	Status  int              `json:"-"`
	Code    int              `json:"code"`
	Message string           `json:"message"`
	Copy    *ChatForwardCopy `json:"data"`
	Depth   int              `json:"-"` // persist alongside the copy, never trust client depth
}

func (s ChatForwardSnapshot) internalAudience() bool {
	src, dst := s.Request.Source, s.Request.Target
	if src == dst {
		return s.SourceGroupID == s.TargetGroupID
	}
	return src.ChannelID != 0 && dst.ChannelID != 0 && s.SourceGroupID == s.TargetGroupID &&
		s.TargetAudienceCanReadSource
}

// EvaluateChatForward authorizes a new copy without dispatching a send or
// loading the source when the feature is disabled.
func EvaluateChatForward(ctx context.Context, req ChatForwardRequest, lookup ChatForwardLookup) ChatForwardDecision {
	if os.Getenv("NEKO_CHAT_FORWARD_ENABLE") != "1" {
		return ChatForwardDecision{Status: http.StatusBadRequest, Code: 40001, Message: reservedChatForward}
	}
	invalid := ChatForwardDecision{Status: http.StatusBadRequest, Code: 40001, Message: "转发参数错误"}
	if !usableChatReadID(req.SenderID) || !usableChatReadID(req.SourceMessageID) || !req.Source.valid() || !req.Target.valid() {
		return invalid
	}
	unavailable := ChatForwardDecision{Status: http.StatusServiceUnavailable, Code: 50301, Message: "服务暂不可用，请稍后重试。"}
	if lookup == nil || ctx.Err() != nil {
		return unavailable
	}
	s, err := lookup(ctx, req)
	missing := ChatForwardDecision{Status: http.StatusNotFound, Code: 40401, Message: "聊天消息不存在"}
	if errors.Is(err, sql.ErrNoRows) {
		return missing
	}
	if err != nil || ctx.Err() != nil || s.Request != req {
		return unavailable
	}
	if s.State != ChatForwardVisible || !s.SourceMember || !s.CanRead || s.ReadRevoked || s.SenderBlocksPeer || s.PeerBlocksSender {
		return missing
	}
	if !s.TargetMember || !s.CanSend {
		return ChatForwardDecision{Status: http.StatusForbidden, Code: 40301, Message: "无权向该会话发送消息"}
	}
	if !req.Source.matchesGroup(s.SourceGroupID) || !req.Target.matchesGroup(s.TargetGroupID) ||
		(req.Source == req.Target && s.SourceGroupID != s.TargetGroupID) {
		return unavailable
	}
	if s.Depth < 0 || s.Depth >= chatForwardMaxDepth || len(s.Payload) > chatForwardMaxBytes || !utf8.Valid(s.Payload) {
		return invalid
	}
	id, err := randomUUID()
	if err != nil {
		return unavailable
	}
	copy := &ChatForwardCopy{CopyID: id}
	if s.internalAudience() {
		copy.SourceMessageID = req.SourceMessageID
	}
	return ChatForwardDecision{Status: http.StatusOK, Code: 200, Message: "ok", Copy: copy, Depth: s.Depth + 1}
}

func (e ChatForwardEndpoint) matchesGroup(group int64) bool {
	if e.ChannelID != 0 {
		return usableChatReadID(group)
	}
	return group == 0
}
