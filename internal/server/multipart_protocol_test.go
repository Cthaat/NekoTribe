package server

import (
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestMultipartSigningFixture(t *testing.T) {
	u, _ := url.Parse("https://objects.example.invalid:9443")
	s := s3Storage{endpoint: *u, bucket: "fixtures", region: "us-east-1", accessKey: "fixture", secretKey: "fixture", token: "demo+/="}
	start, _ := time.Parse("20060102T150405Z", "20260102T030405Z")
	signed := s.signedPart("staging/part A", "a+/=", 2, 1, start, 900)
	if !strings.Contains(signed, "/fixtures/staging/part%20A?") || !strings.Contains(signed, "X-Amz-Security-Token=demo%2B%2F%3D") || !strings.HasSuffix(signed, "X-Amz-Signature=6b57c1fb01708be162691c2c22f3054435e38df0be44af8974a59379d58bc6b0") {
		t.Fatal("canonical PUT differs from frozen fixture")
	}
	if signed == s.signedPart("staging/part A", "a+/=", 2, 2, start, 900) {
		t.Fatal("size omitted from signature")
	}
	if partCount(524288000) != 63 || partBytes(524288000, 63) != 4194304 {
		t.Fatal("part boundary")
	}
}
