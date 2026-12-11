package server

import "testing"

func TestManagedPreviewGroupAliases(t *testing.T) {
	policy := StorageURLPolicy{PublicBase: "/assets", CDNBaseURL: "https://cdn.example"}
	const key = "posts/b13/v1/7/20/01234567-1234-4234-8234-123456789abc/thumb.jpg"
	for _, value := range []string{"  /assets/" + key + "?size=1  ", "/upload/" + key + "#fragment", "https://old.example/uploads/" + key, "https://cdn.example/assets/" + key} {
		got, err := previewAliasKey(policy, value)
		if err != nil || got != key {
			t.Errorf("managed URL %q produced %q, %v", value, got, err)
		}
	}
	if got, err := previewAliasKey(policy, "https://external.example/image.jpg"); err != nil || got != "" {
		t.Fatal("external URL classified as managed")
	}
}

func TestPreviewProjectionRequiresOnePublishedSet(t *testing.T) {
	const original = "posts/images/sample.png"
	const hash = "L00000fQfQfQfQfQfQfQfQfQfQfQ"
	const thumb = "/storage/" + original + ".thumb.jpg"
	for _, tc := range []struct {
		name, thumb, medium, hash string
		wantSet, wantThumb        bool
	}{
		{"complete", thumb, original + ".medium.jpg", hash, true, true},
		{"foreign thumbnail", "/storage/posts/images/other.png.thumb.jpg", original + ".medium.jpg", hash, false, false},
		{"foreign medium", thumb, "posts/images/other.png.medium.jpg", hash, false, false},
		{"partial", thumb, original + ".medium.jpg", "", false, false},
		{"historical thumbnail", "/storage/posts/images/archived.jpg", "", "", false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			media := PostMedia{MediaID: 20, Status: "ready", PublicURL: "/storage/" + original, originalKey: original, ThumbnailURL: &tc.thumb, mediumKey: tc.medium, BlurHash: tc.hash}
			if err := normalizePostMedia(StorageURLPolicy{}, &media); err != nil {
				t.Fatal(err)
			}
			if (media.Variants != nil) != tc.wantSet || (media.BlurHash != "") != tc.wantSet || (media.ThumbnailURL != nil) != tc.wantThumb {
				t.Fatalf("unexpected projection %+v", media)
			}
		})
	}
}
