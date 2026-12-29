package server

import (
	"context"
	"errors"
	"net/http"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	socialReactionLimit = 3
	socialStatusTTL     = 24 * time.Hour
	socialUTCMillis     = "2006-01-02T15:04:05.000Z"
)

var (
	socialStatusEmojis   = [...]string{"😊", "☕", "🎧", "💻", "📚", "🌙", "🎮", "💤"}
	socialReactionEmojis = [...]string{"👍", "❤️", "😂", "😮", "😢", "🎉"}
	socialUnsafeText     = regexp.MustCompile(`(?i)[<>]|https?://|bearer |private key|(?:cookie|token|password|api[_-]?key) *[:=]`)
	socialContact        = regexp.MustCompile(`[^ @]+@[^ @]+\.[^ @]+|[0-9]{7,}`)
	socialImageKey       = regexp.MustCompile(`^posts/images/([1-9][0-9]*)/[0-9]{4}/(?:0[1-9]|1[0-2])/([0-9a-f-]{36})\.(?:jpe?g|png|webp|avif)$`)
	socialMultipartKey   = regexp.MustCompile(`^posts/b13/v1/([1-9][0-9]*)/([1-9][0-9]*)/([0-9a-f-]{36})/original$`)
)

// SocialError carries only an HTTP status. Driver and input details stay private.
type SocialError int

func (e SocialError) Code() int { return int(e)*100 + 1 }
func (e SocialError) Error() string {
	if e == http.StatusNotFound {
		return "资源不存在"
	}
	return http.StatusText(int(e))
}

type ProfileStatus struct {
	Emoji     string `json:"emoji"`
	Text      string `json:"text"`
	ExpiresAt string `json:"expiresAt"`
}

type ProfileView struct {
	ViewerID int64          `json:"viewer_id"`
	UserID   int64          `json:"user_id"`
	CoverURL *string        `json:"cover_url"`
	Status   *ProfileStatus `json:"status"`
}

type CoverIdentity struct {
	MediaID       int64  `json:"mediaId"`
	StorageKey    string `json:"storageKey"`
	ObjectVersion string `json:"objectVersion"`
}

type CoverAsset struct {
	CoverIdentity
	OwnerID                                  int64
	AccessScope, Status, MediaType, MIMEType string
}

type CoverBinding struct {
	CoverIdentity
	BindingID string `json:"bindingId"`
}

// CoverRelease requests a reference check, never a direct object deletion.
// The consumer deduplicates by binding ID and rechecks ownership and version.
type CoverRelease struct {
	CoverBinding
	OwnerID int64  `json:"ownerId"`
	Kind    string `json:"kind"`
}

type SocialProfile struct {
	Cover  *CoverBinding
	Status *ProfileStatus
}

type SocialAccount struct {
	Active            bool
	ProfileVisibility string
}

type SocialPost struct {
	AuthorID         int64
	Kind             string
	Deleted, CanView bool
}

type SocialBlocks struct{ Outgoing, Incoming bool }

func (b SocialBlocks) blocked() bool { return b.Outgoing || b.Incoming }

type ReactionRow struct {
	UserID                   int64
	Emoji                    string
	Active                   bool
	ViewerEdges, AuthorEdges SocialBlocks
}

type PostReaction struct {
	Emoji       string `json:"emoji"`
	Count       int64  `json:"count"`
	ReactedByMe bool   `json:"reacted_by_me"`
}

type PostReactions struct {
	ViewerID  int64                                   `json:"viewer_id"`
	PostID    int64                                   `json:"post_id"`
	Reactions [len(socialReactionEmojis)]PostReaction `json:"reactions"`
}

type SocialScope struct {
	Kind        string
	ActorID, ID int64
	Write       bool
}

// SocialRepository binds the authenticated actor to one consistent transaction.
// Serialize writes on the owner/post even if no child rows exist, recheck access
// under lock, expose own writes and roll back on callback error.
type SocialRepository interface {
	Transaction(context.Context, SocialScope, func(SocialTransaction) error) error
}

// SocialTransaction returns zero records for missing rows. ReactionRows joins
// both directions of the viewer and author block edges in the same snapshot.
type SocialTransaction interface {
	Now() time.Time
	Account(id int64) (SocialAccount, error)
	Blocks(viewer, owner int64) (SocialBlocks, error)
	Profile(owner int64) (SocialProfile, error)
	MediaByKey(key string) (CoverAsset, error)
	SetCover(owner int64, binding *CoverBinding) error
	EnqueueRelease(CoverRelease) error
	SetStatus(owner int64, status *ProfileStatus) error
	Post(viewer, post int64) (SocialPost, error)
	ReactionRows(post, viewer, author int64) ([]ReactionRow, error)
	// Enforce uniqueness on (post, user, emoji).
	SetReaction(post, user int64, emoji string, present bool) error
}

type VNext2Social struct{ Repo SocialRepository }

func socialEnabled() bool { return os.Getenv("NEKO_VNEXT2_SOCIAL_ENABLE") == "1" }

func (s VNext2Social) run(ctx context.Context, scope SocialScope, action func(SocialTransaction, time.Time) error) error {
	if !socialEnabled() {
		return SocialError(404)
	}
	if !usableChatReadID(scope.ActorID) {
		return SocialError(401)
	}
	if !usableChatReadID(scope.ID) {
		return SocialError(400)
	}
	selfOnly := scope.Kind == "profile" && scope.Write
	target := scope.ID
	if selfOnly {
		scope.ID = scope.ActorID
	}
	if s.Repo == nil || ctx.Err() != nil {
		return SocialError(503)
	}
	err := s.Repo.Transaction(ctx, scope, func(tx SocialTransaction) error {
		if !socialEnabled() {
			return SocialError(404)
		}
		now := tx.Now()
		if now.IsZero() || ctx.Err() != nil {
			return SocialError(503)
		}
		actor, err := tx.Account(scope.ActorID)
		if err != nil {
			return err
		}
		if !actor.Active {
			return SocialError(401)
		}
		if selfOnly && target != scope.ActorID {
			return SocialError(403)
		}
		return action(tx, now.UTC().Truncate(time.Millisecond))
	})
	if err != nil {
		var domain SocialError
		if errors.As(err, &domain) {
			return domain
		}
		return SocialError(503)
	}
	return nil
}

func socialVisible(tx SocialTransaction, viewer, owner int64) error {
	if viewer == owner {
		return nil
	}
	account, err := tx.Account(owner)
	if err != nil {
		return err
	}
	if !account.Active || account.ProfileVisibility != "public" {
		return SocialError(404)
	}
	edges, err := tx.Blocks(viewer, owner)
	if err != nil {
		return err
	}
	if edges.blocked() {
		return SocialError(404)
	}
	return nil
}

func cleanSocialStatus(in ProfileStatus, now time.Time) (ProfileStatus, bool) {
	layout := "2006-01-02T15:04:05Z"
	if len(in.ExpiresAt) == len(socialUTCMillis) {
		layout = socialUTCMillis
	}
	end, err := time.Parse(layout, in.ExpiresAt)
	if err != nil || end.Year() < 1000 || end.Format(layout) != in.ExpiresAt || !end.After(now) || end.Sub(now) > socialStatusTTL {
		return ProfileStatus{}, false
	}
	if !slices.Contains(socialStatusEmojis[:], in.Emoji) || len(in.Text) > 512*3 || !utf8.ValidString(in.Text) || len(utf16.Encode([]rune(in.Text))) > 512 {
		return ProfileStatus{}, false
	}
	text := strings.Join(strings.FieldsFunc(searchNFC(in.Text), func(r rune) bool {
		return jsTrimSpace(r) || unicode.IsControl(r) || unicode.Is(unicode.Cf, r)
	}), " ")
	if text == "" || utf8.RuneCountInString(text) > 40 || socialUnsafeText.MatchString(text) {
		return ProfileStatus{}, false
	}
	in.Text = socialContact.ReplaceAllString(text, "***")
	in.ExpiresAt = end.Format(socialUTCMillis)
	return in, true
}

// Only canonical originals can reach the local asset lookup. No URL resolution.
func socialCoverKey(owner int64, key string) (media string, ok bool) {
	if len(key) > 500 {
		return "", false
	}
	id := strconv.FormatInt(owner, 10)
	if m := socialImageKey.FindStringSubmatch(key); m != nil {
		return "", m[1] == id && uploadUUID.MatchString(m[2])
	}
	if m := socialMultipartKey.FindStringSubmatch(key); m != nil {
		return m[2], m[1] == id && uploadUUID.MatchString(m[3])
	}
	return "", false
}

func socialCoverAsset(tx SocialTransaction, owner int64, key string) (CoverIdentity, error) {
	media, ok := socialCoverKey(owner, key)
	if !ok {
		return CoverIdentity{}, nil
	}
	a, err := tx.MediaByKey(key)
	if err != nil {
		return CoverIdentity{}, err
	}
	if a.StorageKey != key || a.OwnerID != owner || !usableChatReadID(a.MediaID) ||
		a.AccessScope != "public" || a.Status != "ready" || a.MediaType != "image" ||
		a.ObjectVersion == "" || media != "" && media != strconv.FormatInt(a.MediaID, 10) {
		return CoverIdentity{}, nil
	}
	switch a.MIMEType {
	case "image/jpeg", "image/png", "image/webp", "image/avif":
		return a.CoverIdentity, nil
	}
	return CoverIdentity{}, nil
}

type socialProfileChange func(SocialTransaction, SocialProfile, time.Time) error

func (s VNext2Social) profile(ctx context.Context, viewer, owner int64, change socialProfileChange) (ProfileView, error) {
	view := ProfileView{ViewerID: viewer, UserID: owner}
	err := s.run(ctx, SocialScope{"profile", viewer, owner, change != nil}, func(tx SocialTransaction, now time.Time) error {
		if err := socialVisible(tx, viewer, owner); err != nil {
			return err
		}
		profile, err := tx.Profile(owner)
		if err != nil {
			return err
		}
		if change != nil {
			if err := change(tx, profile, now); err != nil {
				return err
			}
			profile, err = tx.Profile(owner)
			if err != nil {
				return err
			}
		}
		if cover := profile.Cover; cover != nil {
			asset, err := socialCoverAsset(tx, owner, cover.StorageKey)
			if err != nil {
				return err
			}
			if asset.MediaID != 0 && asset == cover.CoverIdentity {
				url := "/storage/" + asset.StorageKey
				view.CoverURL = &url
			}
		}
		if profile.Status != nil {
			if status, ok := cleanSocialStatus(*profile.Status, now); ok {
				view.Status = &status
			}
		}
		return nil
	})
	if err != nil {
		return ProfileView{}, err
	}
	return view, nil
}

func (s VNext2Social) GetProfile(ctx context.Context, viewer, owner int64) (ProfileView, error) {
	return s.profile(ctx, viewer, owner, nil)
}

func (s VNext2Social) SetCover(ctx context.Context, actor, owner int64, coverURL string) (ProfileView, error) {
	return s.profile(ctx, actor, owner, func(tx SocialTransaction, p SocialProfile, _ time.Time) error {
		key, relative := strings.CutPrefix(coverURL, "/storage/")
		if _, valid := socialCoverKey(owner, key); !relative || !valid {
			return SocialError(400)
		}
		asset, err := socialCoverAsset(tx, owner, key)
		if err != nil {
			return err
		}
		if asset.MediaID == 0 {
			return SocialError(404)
		}
		if p.Cover != nil && p.Cover.CoverIdentity == asset {
			return nil
		}
		id, err := randomUUID()
		if err != nil {
			return err
		}
		return changeSocialCover(tx, owner, p.Cover, &CoverBinding{asset, id})
	})
}

func (s VNext2Social) RemoveCover(ctx context.Context, actor, owner int64) (ProfileView, error) {
	return s.profile(ctx, actor, owner, func(tx SocialTransaction, p SocialProfile, _ time.Time) error {
		if p.Cover == nil {
			return nil
		}
		return changeSocialCover(tx, owner, p.Cover, nil)
	})
}

func changeSocialCover(tx SocialTransaction, owner int64, old, next *CoverBinding) error {
	if old == nil {
		return tx.SetCover(owner, next)
	}
	// Snapshot the prior binding before a repository can update it in place.
	release := CoverRelease{CoverBinding: *old, OwnerID: owner, Kind: "release-profile-cover-if-unreferenced"}
	if err := tx.SetCover(owner, next); err != nil {
		return err
	}
	return tx.EnqueueRelease(release)
}

func (s VNext2Social) SetStatus(ctx context.Context, actor, owner int64, in ProfileStatus) (ProfileView, error) {
	return s.profile(ctx, actor, owner, func(tx SocialTransaction, p SocialProfile, now time.Time) error {
		status, ok := cleanSocialStatus(in, now)
		if !ok {
			return SocialError(400)
		}
		if p.Status != nil && *p.Status == status {
			return nil
		}
		return tx.SetStatus(owner, &status)
	})
}

func (s VNext2Social) RemoveStatus(ctx context.Context, actor, owner int64) (ProfileView, error) {
	return s.profile(ctx, actor, owner, func(tx SocialTransaction, p SocialProfile, _ time.Time) error {
		if p.Status == nil {
			return nil
		}
		return tx.SetStatus(owner, nil)
	})
}

func socialReactionSummary(tx SocialTransaction, viewer, post, author int64) (PostReactions, error) {
	rows, err := tx.ReactionRows(post, viewer, author)
	if err != nil {
		return PostReactions{}, err
	}
	result := PostReactions{ViewerID: viewer, PostID: post}
	for i, emoji := range socialReactionEmojis {
		result.Reactions[i].Emoji = emoji
	}
	for _, row := range rows {
		if !row.Active || row.ViewerEdges.blocked() || row.AuthorEdges.blocked() {
			continue
		}
		i := slices.Index(socialReactionEmojis[:], row.Emoji)
		if i < 0 {
			continue
		}
		entry := &result.Reactions[i]
		entry.Count++
		if row.UserID == viewer {
			entry.ReactedByMe = true
		}
	}
	return result, nil
}

type socialReactionChange struct {
	emoji   string
	present bool
}

func (s VNext2Social) reactions(ctx context.Context, viewer, post int64, change *socialReactionChange) (PostReactions, error) {
	var result PostReactions
	err := s.run(ctx, SocialScope{"post", viewer, post, change != nil}, func(tx SocialTransaction, _ time.Time) error {
		p, err := tx.Post(viewer, post)
		if err != nil {
			return err
		}
		if p.Kind != "post" || p.Deleted || !p.CanView || !usableChatReadID(p.AuthorID) {
			return SocialError(404)
		}
		if err := socialVisible(tx, viewer, p.AuthorID); err != nil {
			return err
		}
		result, err = socialReactionSummary(tx, viewer, post, p.AuthorID)
		if err != nil || change == nil {
			return err
		}
		i := slices.Index(socialReactionEmojis[:], change.emoji)
		if i < 0 {
			return SocialError(400)
		}
		if result.Reactions[i].ReactedByMe == change.present {
			return nil
		}
		if change.present {
			mine := 0
			for _, item := range result.Reactions {
				if item.ReactedByMe {
					mine++
				}
			}
			if mine >= socialReactionLimit {
				return SocialError(409)
			}
		}
		if err := tx.SetReaction(post, viewer, change.emoji, change.present); err != nil {
			return err
		}
		result, err = socialReactionSummary(tx, viewer, post, p.AuthorID)
		return err
	})
	if err != nil {
		return PostReactions{}, err
	}
	return result, nil
}

func (s VNext2Social) GetReactions(ctx context.Context, viewer, post int64) (PostReactions, error) {
	return s.reactions(ctx, viewer, post, nil)
}

func (s VNext2Social) AddReaction(ctx context.Context, actor, post int64, emoji string) (PostReactions, error) {
	return s.reactions(ctx, actor, post, &socialReactionChange{emoji, true})
}

func (s VNext2Social) RemoveReaction(ctx context.Context, actor, post int64, emoji string) (PostReactions, error) {
	return s.reactions(ctx, actor, post, &socialReactionChange{emoji, false})
}
