package server

import (
	"encoding/json"
	"testing"
)

func TestReceiptUsesCompactUnicodePairArrays(t *testing.T) {
	r := []partReceipt{{1, "\"a<&界\u2028\""}, {2, "\"b\\c\""}}
	want := bytesDigest([]byte("[[1,\"\\\"a<&界\u2028\\\"\"],[2,\"\\\"b\\\\c\\\"\"]]"))
	if receiptFingerprint(r) != want {
		t.Fatal("cross-stack JSON bytes differ")
	}
	var f map[string]json.RawMessage
	for _, body := range []string{`{"parts":[{"part_number":2,"etag":"\"x\""}]}`, `{"parts":[]}`, `{"parts":[{"part_number":1,"etag":"no-quotes"}]}`} {
		if json.Unmarshal([]byte(body), &f) != nil {
			continue
		}
		if _, ok := receipts(f); ok {
			t.Fatal("invalid receipt admitted")
		}
	}
}
