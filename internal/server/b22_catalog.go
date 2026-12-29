package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"os"
)

const (
	callHistoryCatalogSHA        = "b9a43300d428f7003a8458862e1ff643d6e764b807681eeff2bf11ce200e243d"
	callHistoryCatalogUnifiedSHA = "61d2602b7c4cfcbb2eab942943191bd4ec88bddf6a67d28d2e7fc750322aeb2a"
)

// The exact eight B2.1-only entries of the frozen 80-ID union. The other 72
// entries come from the hash-pinned B2.2 feature catalog.
var b21CombinedLedgerSteps = map[string]string{
	"t28-bookmark-collections":         "6071aa78fb50077b8801b26d633455c0433c781b5b14f78e70983b57a1a97285",
	"t28-bookmark-collection-items":    "37dbfdd7d93828a9646024c09c7fa5e82f633ba8802032f60d766be88a658c6f",
	"t28-bookmark-collection-sequence": "957bd405e1e8593759c57d1e77e08310b24666c805617bc65a08f324c007e3b2",
	"t28-bm-coll-owner-idx":            "d995200776601bba393e8ba14ab6b1a6eaf4b24853e8897cf5f73412866f2e8e",
	"t28-bm-item-owner-post-idx":       "592ed83d016cef959ba4373d0718610fb7ee22e2893d5036200943757ec9d9ac",
	"b21-post-revision-seq":            "c35a81301c6dac8f87b12bc800a505a61b931c5791de39a15443720a554b1550",
	"b21-post-revisions":               "e8c80e45845896e887f80326f6fba2fa204c980d83fbb0786d9e35f0b9ca5adb",
	"b21-post-revisions-expiry":        "a509f0c9878132cc0703036585449879fbdb21aa55f25c02844e24c71df860b2",
}

func loadB22Catalog(path string, embedded []byte, legacySHA, unifiedSHA string) *schemaCatalog {
	var raw []byte
	if path == "" {
		raw = embedded
	} else {
		var err error
		raw, err = os.ReadFile(path)
		if err != nil {
			return nil
		}
	}
	raw = bytes.ReplaceAll(raw, []byte("\r\n"), []byte("\n"))
	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:])
	var catalog schemaCatalog
	if json.Unmarshal(raw, &catalog) != nil {
		return nil
	}
	switch digest {
	case legacySHA:
		if len(catalog.MigrationChecksums) != 72 {
			return nil
		}
		for id, checksum := range b21CombinedLedgerSteps {
			if _, exists := catalog.MigrationChecksums[id]; exists {
				return nil
			}
			catalog.MigrationChecksums[id] = checksum
		}
	case unifiedSHA:
		if len(catalog.MigrationChecksums) != unifiedMigrationCount {
			return nil
		}
		for id, checksum := range b21CombinedLedgerSteps {
			if catalog.MigrationChecksums[id] != checksum {
				return nil
			}
		}
	default:
		return nil
	}
	return &catalog
}

func readyB22Catalog(ctx context.Context, q schemaQueryer, catalog *schemaCatalog, feature string) error {
	if catalog == nil || validateFeatureSchema(ctx, q, *catalog, feature) != nil {
		return errSessionStore
	}
	ledger, err := schemaRows(ctx, q, `SELECT table_name AS NAME FROM user_tables WHERE table_name=:name`, sql.Named("name", catalog.Ledger.Table))
	if err != nil || len(ledger) != 1 {
		return errSessionStore
	}
	steps, err := schemaRows(ctx, q, `SELECT step_id, checksum FROM n_schema_migrations`)
	if err != nil {
		return errSessionStore
	}
	actual := make(map[string]string, len(steps))
	for _, step := range steps {
		actual[schemaText(step["STEP_ID"])] = schemaText(step["CHECKSUM"])
	}
	for _, step := range catalog.Feature.Steps {
		if expected := catalog.MigrationChecksums[step.ID]; expected == "" || expected != actual[step.ID] {
			return errSessionStore
		}
	}
	return nil
}
