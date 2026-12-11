package server

import (
	"context"
	"database/sql"
	"net/url"
	"os"
	"strings"
	"unicode/utf8"
)

// MediaDeleteObject is the complete provenance lookup tuple shared by R3.
type MediaDeleteObject struct {
	MediaID, OwnerID              int64
	Role, StoreKind, StoreID, Key string
}

type MediaDeleteIdentity struct {
	Kind, Value string
}

type MediaDeleteIntent struct {
	MediaDeleteObject
	MediaDeleteIdentity
	Epoch int64
}

// Reserve proves each role under the namespace/key exclusion and makes its
// reservation durable in tx. Repeated keys share the exclusion, which survives an ambiguous commit.
// WithClaim verifies continuity and binding, fences all writers for the epoch,
// and audits act. It supplies a pinned local volume or attests the S3 namespace
// and protection against exposing older versions. Acknowledgement requires act's observation.
type MediaDeleteAdapter interface {
	Reserve(context.Context, *sql.Tx, MediaDeleteObject) (MediaDeleteIdentity, error)
	WithClaim(ctx context.Context, tx *sql.Tx, intent MediaDeleteIntent, act func(*os.Root) (MediaDeleteDecision, error)) (MediaDeleteDecision, error)
}

type MediaDeleteDecision string

const (
	DeleteRemoved   MediaDeleteDecision = "removed"
	DeleteAbsent    MediaDeleteDecision = "already-absent"
	DeleteShared    MediaDeleteDecision = "changed/shared"
	DeleteUnknown   MediaDeleteDecision = "unknown"
	DeleteTransient MediaDeleteDecision = "transient"
)

func (cfg LocalStorageConfig) cleanupBinding() (kind, id string) {
	switch {
	case cfg.Unsupported:
		return "", ""
	case cfg.provider == "s3" && cfg.s3 != nil:
		kind, id = "s3", cfg.storeID
	case (cfg.provider == "" || cfg.provider == "local") && cfg.s3 == nil:
		kind, id = "local", cfg.localStoreID
	}
	if !storeIDPattern.MatchString(id) {
		return "", ""
	}
	return kind, id
}

func checkDeleteOutbox(ctx context.Context, q schemaQueryer, c *schemaCatalog) error {
	if c == nil {
		return errMediaSchema
	}
	return validateFeatureSchema(ctx, q, *c, "media-delete-outbox")
}

func validCleanupIdentity(kind string, identity MediaDeleteIdentity) bool {
	if identity.Kind == "fenced-sha256" {
		return uploadSHA.MatchString(identity.Value)
	}
	return kind == "s3" && identity.Kind == "s3-version" && identity.Value != "" &&
		strings.TrimSpace(identity.Value) == identity.Value && identity.Value != "null" &&
		len(identity.Value) <= 1024 && utf8.ValidString(identity.Value) && !strings.ContainsAny(identity.Value, "\r\n\x00")
}

// A deployment may resolve a recorded historical URL using its provenance
// inventory. An empty key is safe only with affirmative external evidence.
type mediaDeleteURLResolver interface {
	ResolveRecordedMediaURL(context.Context, *sql.Tx, int64, string, string) (key string, external bool, err error)
}

func recordedDeleteKey(ctx context.Context, tx *sql.Tx, cfg LocalStorageConfig, policy StorageURLPolicy, media int64, role, raw string) (string, error) {
	value := strings.TrimFunc(raw, jsTrimSpace)
	if value == "" {
		return "", nil
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.User != nil || strings.Contains(value, "\\") {
		return "", errMediaSchema
	}
	ref := *parsed
	ref.RawQuery, ref.Fragment, ref.ForceQuery = "", "", false
	if key, err := mediaManagedKey(policy, ref.String()); err != nil || key != "" {
		return key, err
	}
	policy.CDNBaseURL = ""
	if key, err := mediaManagedKey(policy, ref.String()); err != nil || key != "" {
		return key, err
	}
	if resolver, ok := cfg.DeleteAdapter.(mediaDeleteURLResolver); ok {
		key, external, err := resolver.ResolveRecordedMediaURL(ctx, tx, media, role, value)
		if err == nil && key != "" && !external {
			return key, nil
		}
		if err == nil && key == "" && external && parsed.Host != "" && (parsed.Scheme == "https" || parsed.Scheme == "http") {
			return "", nil
		}
	}
	return "", errMediaSchema
}

// Keys are taken exclusively from the locked asset. A historical recorded
// thumbnail may have a different name; its generation still needs proof.
func enqueueMediaDelete(ctx context.Context, tx *sql.Tx, cfg LocalStorageConfig, policy StorageURLPolicy, media, owner int64, original, public, thumb, medium string) error {
	if original == "" && public == privateMediaContentPath(media) {
		return errMediaSchema
	}
	if original == "" {
		var err error
		original, err = recordedDeleteKey(ctx, tx, cfg, policy, media, "original", public)
		if err != nil {
			return errMediaSchema
		}
	}
	thumbnail, err := recordedDeleteKey(ctx, tx, cfg, policy, media, "thumb", thumb)
	if err != nil || medium != "" && (!ownedPreviewKey(original, medium, "medium") || !ownedPreviewKey(original, thumbnail, "thumb")) {
		return errMediaSchema
	}
	if isPrivateStorageKey(original) && (thumbnail != "" || medium != "") {
		return errMediaSchema
	}
	kind, storeID := cfg.cleanupBinding()
	var targets []MediaDeleteIntent
	for _, object := range []struct{ role, key string }{{"original", original}, {"thumb", thumbnail}, {"medium", medium}} {
		if object.key == "" {
			continue
		}
		key, err := normalizeLocalFileKey(object.key)
		if err != nil || key != object.key || len(key) > 500 || reservedMediaKey(key) ||
			!(strings.HasPrefix(key, "posts/") || strings.HasPrefix(key, "avatars/") || object.role == "original" && isPrivateStorageKey(key)) {
			return errMediaSchema
		}
		if err := checkDeleteObjectReferences(ctx, tx, media, key, media); err != nil {
			return err
		}
		targets = append(targets, MediaDeleteIntent{MediaDeleteObject: MediaDeleteObject{media, owner, object.role, kind, storeID, key}})
	}
	var proven []MediaDeleteIntent
	identities := make(map[string]MediaDeleteIdentity)
	for _, target := range targets {
		if kind == "" || cfg.DeleteAdapter == nil {
			return errMediaSchema
		}
		identity, err := cfg.DeleteAdapter.Reserve(ctx, tx, target.MediaDeleteObject)
		if err != nil || !validCleanupIdentity(kind, identity) {
			return errMediaSchema
		}
		// Every proof is for the same configured store kind and ID.
		if prior, ok := identities[target.Key]; ok {
			if prior != identity {
				return errMediaSchema
			}
			continue
		}
		identities[target.Key] = identity
		target.MediaDeleteIdentity = identity
		proven = append(proven, target)
	}
	for _, target := range proven {
		const insert = `INSERT INTO n_media_delete_outbox
(media_id,object_role,owner_id,store_kind,store_id,object_key,identity_kind,identity_value,state,lease_epoch,next_attempt_at,lease_until)
VALUES (:media,:role,:owner,:kind,:store_id,:object_key,:identity_kind,:identity_value,'pending',0,` + dbUTC + `,NULL)`
		if err := writeOneChatRow(ctx, tx, insert, media, target.Role, owner, kind, storeID, target.Key, target.Kind, target.Value); err != nil {
			return errMediaSchema
		}
	}
	return nil
}
