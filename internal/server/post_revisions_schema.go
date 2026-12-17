package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

const (
	postRevisionsCatalogSHA        = "70c02725476b667e0e8232cbf5966fc40c4657442ddde5486ddef2e433f3e3ad"
	postRevisionsCatalogUnifiedSHA = "38e279269231852eb5a60bedfab93442551f435adbfa9c7dd1130341bf47ff6d"
)

var errPostRevisionsUnavailable = errors.New("post revisions unavailable")

type postRevisionsConfig struct {
	enabled       bool
	catalog       *schemaCatalog
	reviewersPath string
}
type postRevisionsContext struct{}

func loadPostRevisions(lookup func(string) (string, bool)) postRevisionsConfig {
	flag, _ := lookup("NEKOTRIBE_POST_REVISIONS")
	path, _ := lookup("NEKOTRIBE_POST_REVISIONS_CATALOG")
	reviewersPath, _ := lookup("NEKO_UNREAD_MODERATION_ACCOUNTS_FILE")
	cfg := postRevisionsConfig{enabled: flag != "0", reviewersPath: reviewersPath}
	var raw []byte
	if path == "" {
		raw = contracts.PostRevisionsSchemaCatalog
	} else {
		var err error
		raw, err = os.ReadFile(path)
		if err != nil {
			return cfg
		}
	}
	raw = bytes.ReplaceAll(raw, []byte("\r\n"), []byte("\n"))
	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:])
	var catalog schemaCatalog
	if (digest == postRevisionsCatalogSHA || digest == postRevisionsCatalogUnifiedSHA) && json.Unmarshal(raw, &catalog) == nil {
		cfg.catalog = &catalog
	}
	return cfg
}

func readyPostRevisions(ctx context.Context, q schemaQueryer, cfg postRevisionsConfig) error {
	if !cfg.enabled || cfg.catalog == nil || validateFeatureSchema(ctx, q, *cfg.catalog, "post-revisions") != nil {
		return errPostRevisionsUnavailable
	}
	return nil
}
