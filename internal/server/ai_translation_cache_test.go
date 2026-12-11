package server

import (
	"encoding/hex"
	"testing"

	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

func TestTranslationCacheFrozenVectors(t *testing.T) {
	fixtureKey := make([]byte, 32)
	for i := range fixtureKey {
		fixtureKey[i] = byte(i)
	}
	cache := translationCacheConfig{fixtureKey, "3", "fixture-lab"}
	for _, fixture := range []struct {
		id, source, binding, frame, digest string
	}{
		{"omitted-source", "auto", "model-82",
			"000000166e656b6f2d61692d7472616e736c6174696f6e2d763100000001330000000b666978747572652d6c61620000000234320000000c2020636166c3a9f09f90880a000000046175746f000000077a682d48616e7300000001310000000131000000086d6f64656c2d3832",
			"fb4c069dd0b7c2f6e2b68bbca35ac2ae8ad260411412d980eab51da97986b6c8"},
		{"rebuilt-provider", "en", "model-83",
			"000000166e656b6f2d61692d7472616e736c6174696f6e2d763100000001330000000b666978747572652d6c61620000000234320000000c2020636166c3a9f09f90880a00000002656e000000077a682d48616e7300000001310000000131000000086d6f64656c2d3833",
			"b6d99d65270115d69810088a554287ab326235df7f3ddbe4f987711d480433c6"},
	} {
		t.Run(fixture.id, func(t *testing.T) {
			input := translationInput{"  café🐈\n", fixture.source, "zh-Hans"}
			binding := translationBinding{model: ai.Selection{ConfigurationRevision: 1}, generation: fixture.binding}
			if got := hex.EncodeToString(cache.frame(42, input, binding)); got != fixture.frame {
				t.Fatalf("translation cache frame = %q, want %q", got, fixture.frame)
			}
			if got := cache.key(42, input, binding); got != "neko:ai:translate:v1:"+fixture.digest {
				t.Fatalf("translation cache key = %q, want frozen digest %q", got, fixture.digest)
			}
		})
	}
}
