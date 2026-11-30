package server

import (
	"encoding/json"
	"os"
	"testing"
)

func TestTranslationLinkFrozenVectors(t *testing.T) {
	raw, err := os.ReadFile("testdata/b23-translation-link-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Revision int
		Cases    []struct {
			ID, Input, Output string
			Accept            bool
		}
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	if fixture.Revision != 1 || len(fixture.Cases) != 14 {
		t.Fatalf("unexpected link fixture shape: revision %d, %d cases", fixture.Revision, len(fixture.Cases))
	}
	for _, test := range fixture.Cases {
		t.Run(test.ID, func(t *testing.T) {
			if got := permitsTranslationLinks(test.Input, test.Output); got != test.Accept {
				t.Fatalf("permits links = %t, want %t", got, test.Accept)
			}
		})
	}
}
