package server

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"testing"
)

func TestPrivatePreviewProjectionDropsMetadata(t *testing.T) {
	thumb := "/storage/posts/images/other.jpg"
	m := PostMedia{MediaID: 9, PublicURL: privateMediaContentPath(9), ThumbnailURL: &thumb, BlurHash: "L00000fQfQfQfQfQfQfQfQfQfQfQ", mediumKey: "posts/images/medium.jpg", Variants: &mediaVariants{}}
	if normalizePostMedia(StorageURLPolicy{}, &m) != nil || m.ThumbnailURL != nil || m.Variants != nil || m.BlurHash != "" {
		t.Fatal("private derivative escaped projection")
	}
}
func TestFrozenBlackMediaPreview(t *testing.T) {
	im := image.NewGray(image.Rect(0, 0, 1600, 800))
	var file bytes.Buffer
	if err := png.Encode(&file, im); err != nil {
		t.Fatal(err)
	}
	p, ok := renderPreviews(context.Background(), bytes.NewReader(file.Bytes()), int64(file.Len()))
	if !ok || p.Hash != "L00000fQfQfQfQfQfQfQfQfQfQfQ" {
		t.Fatal("black preview hash", p.Hash)
	}
	for i, b := range [][]byte{p.Thumb, p.Medium} {
		cfg, e := jpeg.DecodeConfig(bytes.NewReader(b))
		size := []int{320, 1280}[i]
		if e != nil || cfg.Width != size || cfg.Height != size/2 {
			t.Fatal(cfg, e)
		}
	}
	tiny := image.NewNRGBA(image.Rect(0, 0, 2, 1))
	tiny.SetNRGBA(0, 0, color.NRGBA{R: 255, A: 255})
	rot := scaledPreview(tiny, 6, 320)
	if rot.Bounds().Dx() != 1 || rot.RGBAAt(0, 1) != (color.RGBA{255, 255, 255, 255}) {
		t.Fatal("orientation/alpha")
	}
}
