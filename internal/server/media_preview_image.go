package server

import (
	"bytes"
	"context"
	"encoding/binary"
	"image"

	"image/draw"
	"image/jpeg"
	"io"
	"math"

	xdraw "golang.org/x/image/draw"
)

// Inspect container metadata before decoding pixels. TIFF offsets are relative
// to the TIFF header. PNG acTL indicates animation even if Go decodes frame one.
func previewOrientation(f io.ReaderAt, size int64, format string) (int, bool) {
	orientation := 1
	var h [8]byte
	start := int64(2)
	if format == "png" {
		start = 8
	}
	for pos := start; pos < size; {
		if format == "png" {
			if _, err := f.ReadAt(h[:], pos); err != nil {
				return 0, false
			}
			n := int64(binary.BigEndian.Uint32(h[:4]))
			if n > size-pos-12 {
				return 0, false
			}
			switch string(h[4:]) {
			case "acTL":
				return 0, false
			case "eXIf":
				orientation = readOrientation(f, pos+8, n)
			case "IEND":
				return orientation, orientation > 0
			}
			pos += 12 + n
		} else {
			if _, err := f.ReadAt(h[:4], pos); err != nil || h[0] != 0xff {
				return 0, false
			}
			if h[1] == 0xff {
				pos++
				continue
			}
			if h[1] == 0xda {
				return orientation, orientation > 0
			}
			n := int64(binary.BigEndian.Uint16(h[2:4]))
			if n < 2 || n > size-pos-2 {
				return 0, false
			}
			if h[1] == 0xe1 && n >= 8 {
				var tag [6]byte
				if _, err := f.ReadAt(tag[:], pos+4); err != nil {
					return 0, false
				}
				if string(tag[:]) == "Exif\x00\x00" {
					orientation = readOrientation(f, pos+10, n-8)
				}
			}
			pos += n + 2
		}
	}
	return 0, false
}

func readOrientation(f io.ReaderAt, offset, n int64) int {
	rd := io.NewSectionReader(f, offset, n)
	var h [12]byte
	if _, e := rd.ReadAt(h[:8], 0); e != nil {
		return 0
	}
	var order binary.ByteOrder
	switch string(h[:2]) {
	case "II":
		order = binary.LittleEndian
	case "MM":
		order = binary.BigEndian
	default:
		return 0
	}
	if order.Uint16(h[2:4]) != 42 {
		return 0
	}
	pos := int64(order.Uint32(h[4:8]))
	if _, e := rd.ReadAt(h[:2], pos); e != nil {
		return 0
	}
	count := int(order.Uint16(h[:2]))
	for i := range count {
		if _, e := rd.ReadAt(h[:], pos+2+int64(i)*12); e != nil {
			return 0
		}
		if order.Uint16(h[:2]) == 274 {
			v := order.Uint16(h[8:10])
			if order.Uint16(h[2:4]) != 3 || order.Uint32(h[4:8]) != 1 || v < 1 || v > 8 {
				return 0
			}
			return int(v)
		}
	}
	return 1
}

func scaledPreview(src image.Image, orient, limit int) *image.RGBA {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	edge := max(w, h)
	if edge > limit {
		scale := func(n int) int { return max(1, int((int64(n)*int64(limit)+int64(edge/2))/int64(edge))) }
		w, h = scale(w), scale(h)
	}
	small := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.Draw(small, small.Bounds(), image.White, image.Point{}, draw.Src)
	xdraw.BiLinear.Scale(small, small.Bounds(), src, b, draw.Over, nil)
	if orient == 1 {
		return small
	}
	bounds := small.Bounds()
	if orient >= 5 {
		bounds = image.Rect(0, 0, h, w)
	}
	out := image.NewRGBA(bounds)
	for y := range h {
		for x := range w {
			dx, dy := x, y
			switch orient {
			case 2:
				dx = w - 1 - x
			case 3:
				dx, dy = w-1-x, h-1-y
			case 4:
				dy = h - 1 - y
			case 5:
				dx, dy = y, x
			case 6:
				dx, dy = h-1-y, x
			case 7:
				dx, dy = h-1-y, w-1-x
			case 8:
				dx, dy = y, w-1-x
			}
			out.SetRGBA(dx, dy, small.RGBAAt(x, y))
		}
	}
	return out
}

type previewImages struct {
	Thumb, Medium []byte
	Hash          string
}

var previewDecodeSlots = make(chan struct{}, 2)

func renderPreviews(ctx context.Context, f io.ReaderAt, n int64) (out previewImages, ok bool) {
	cfg, format, e := image.DecodeConfig(io.NewSectionReader(f, 0, n))
	if e != nil || (format != "jpeg" && format != "png") || cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > 40000000/cfg.Height {
		return out, false
	}
	orientation, ok := previewOrientation(f, n, format)
	if !ok {
		return out, false
	}
	select {
	case previewDecodeSlots <- struct{}{}:
		defer func() { <-previewDecodeSlots }()
	case <-ctx.Done():
		return out, false
	}
	img, _, e := image.Decode(io.NewSectionReader(f, 0, n))
	if e != nil {
		return out, false
	}
	thumb := scaledPreview(img, orientation, 320)
	var a, b bytes.Buffer
	if jpeg.Encode(&a, thumb, nil) != nil || jpeg.Encode(&b, scaledPreview(img, orientation, 1280), nil) != nil {
		return out, false
	}
	return previewImages{a.Bytes(), b.Bytes(), encodePreviewHash(thumb)}, true
}

const previewAlphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~"

func encodePreviewHash(img *image.RGBA) string {
	var linear [256]float64
	for i := range linear {
		v := float64(i) / 255
		if v <= 0.04045 {
			linear[i] = v / 12.92
		} else {
			linear[i] = math.Pow((v+0.055)/1.055, 2.4)
		}
	}
	w, h := img.Bounds().Dx(), img.Bounds().Dy()
	var coeff [12][3]float64
	maxAC := 0.0
	for j := range 3 {
		for i := range 4 {
			f := &coeff[j*4+i]
			normal := 2.0
			if i+j == 0 {
				normal = 1
			}
			xs := make([]float64, w)
			for x := range w {
				xs[x] = math.Cos(math.Pi * float64(i*x) / float64(w))
			}
			for y := range h {
				cy := normal * math.Cos(math.Pi*float64(j*y)/float64(h))
				for x := range w {
					c := img.RGBAAt(x, y)
					basis := xs[x] * cy
					f[0] += basis * linear[c.R]
					f[1] += basis * linear[c.G]
					f[2] += basis * linear[c.B]
				}
			}
			for k := range f {
				f[k] /= float64(w * h)
				if i+j > 0 {
					maxAC = max(maxAC, math.Abs(f[k]))
				}
			}
		}
	}
	var result []byte
	append83 := func(value, digits int) {
		var encoded [4]byte
		for i := digits - 1; i >= 0; i-- {
			encoded[i] = previewAlphabet[value%83]
			value /= 83
		}
		result = append(result, encoded[:digits]...)
	}
	q := min(82, max(0, int(math.Floor(maxAC*166-0.5))))
	append83(21, 1)
	append83(q, 1)
	dc := 0
	for _, v := range coeff[0] {
		if v <= 0.0031308 {
			v *= 12.92
		} else {
			v = 1.055*math.Pow(v, 1/2.4) - 0.055
		}
		dc = dc*256 + int(255*min(1, max(0, v))+0.5)
	}
	append83(dc, 4)
	for _, ac := range coeff[1:] {
		v := 0
		for _, channel := range ac {
			s := channel * 166 / float64(q+1)
			v = v*19 + int(min(18, max(0, math.Floor(math.Copysign(math.Sqrt(math.Abs(s)), s)*9+9.5))))
		}
		append83(v, 2)
	}
	return string(result)
}
