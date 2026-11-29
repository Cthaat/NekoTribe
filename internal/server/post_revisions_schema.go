package server

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
)

const postRevisionsCatalogSHA = "70c02725476b667e0e8232cbf5966fc40c4657442ddde5486ddef2e433f3e3ad"

var errPostRevisionsUnavailable = errors.New("post revisions unavailable")

type postRevisionsConfig struct {
	enabled bool
	catalog *schemaCatalog
}
type postRevisionsContext struct{}

func loadPostRevisions(lookup func(string) (string, bool)) postRevisionsConfig {
	flag, _ := lookup("NEKOTRIBE_POST_REVISIONS")
	path, _ := lookup("NEKOTRIBE_POST_REVISIONS_CATALOG")
	cfg := postRevisionsConfig{enabled: flag == "1"}
	if path == "" {
		return cfg
	}
	raw, err := os.ReadFile(path)
	sum := sha256.Sum256(raw)
	var catalog schemaCatalog
	if err == nil && hex.EncodeToString(sum[:]) == postRevisionsCatalogSHA && json.Unmarshal(raw, &catalog) == nil {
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
