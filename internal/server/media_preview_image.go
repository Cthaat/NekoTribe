// 本文件实现图片预览图生成与 BlurHash 编码管线，涵盖容器元数据预检（排除 APNG 动图并提取 EXIF 方向）、
// 白底合成双线性缩放、方向矫正、JPEG 编码以及 4x3 分量 Base83 BlurHash 计算。
// 上下游交互：由 media_preview.go 中的 publishPreviews 调用 renderPreviews 产出缩略图、中等图和占位哈希。
// 关键不变量：像素解码前限制总像素 ≤ 4000 万防图片炸弹，并通过容量为 2 的并发槽位控制大图解码内存峰值。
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
// previewOrientation 在完整解码像素前顺序扫描 PNG chunk 或 JPEG marker：
// PNG 若包含 acTL（APNG 动图）直接拒绝生成静态预览；遇到 PNG eXIf 或 JPEG APP1 Exif 段时提取方向值（1..8）。
func previewOrientation(f io.ReaderAt, size int64, format string) (int, bool) {
	orientation := 1
	var h [8]byte
	start := int64(2)
	if format == "png" {
		start = 8
	}
	for pos := start; pos < size; {
		if format == "png" {
			// 解析 PNG 块头（4 字节大端长度 + 4 字节类型），按 12+n（含 CRC）步进。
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
			// 解析 JPEG marker 段：跳过填充 0xFF，遇到 SOS（0xDA）图像扫描起始即结束元数据解析。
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
			// 仅处理带 "Exif\0\0" 魔数的 APP1（0xE1）段，偏移 +10 处为内嵌 TIFF 头起始位置。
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

// readOrientation 从 TIFF 头部起始的区间读取 IFD0 条目，提取 EXIF Orientation 标签（ID=274）；
// 若未包含该标签则默认返回 1，若头/字节序/标签类型或取值（非 1..8）损坏则返回 0 表示拒绝预览。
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
	// TIFF 魔数固定为 42；随后读取 IFD0 相对 TIFF 头的偏移及条目数量。
	if order.Uint16(h[2:4]) != 42 {
		return 0
	}
	pos := int64(order.Uint32(h[4:8]))
	if _, e := rd.ReadAt(h[:2], pos); e != nil {
		return 0
	}
	count := int(order.Uint16(h[:2]))
	// 每条 IFD 目录项固定 12 字节；定位标签 274（Orientation）并校验其为单值 SHORT（type=3, count=1）。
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

// scaledPreview 将原图按长边上限 limit 等比双线性缩放到白色不透明底图（避免透明 PNG 转 JPEG 变黑），
// 并根据 EXIF 方向值（1..8）完成镜像翻转或 90°/180°/270° 旋转矫正。
func scaledPreview(src image.Image, orient, limit int) *image.RGBA {
	b := src.Bounds()
	w, h := b.Dx(), b.Dy()
	edge := max(w, h)
	if edge > limit {
		scale := func(n int) int { return max(1, int((int64(n)*int64(limit)+int64(edge/2))/int64(edge))) }
		w, h = scale(w), scale(h)
	}
	// 先铺白底再使用 Over 混合缩放，确保含 Alpha 通道的图片转为 JPEG 时视觉一致。
	small := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.Draw(small, small.Bounds(), image.White, image.Point{}, draw.Src)
	xdraw.BiLinear.Scale(small, small.Bounds(), src, b, draw.Over, nil)
	if orient == 1 {
		return small
	}
	// EXIF 方向 5..8 涉及 90°/270° 转置，目标画布需交换宽高。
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

// previewImages 封装单张图片生成的缩略图 JPEG、中等图 JPEG 与 BlurHash 占位串。
type previewImages struct {
	Thumb, Medium []byte
	Hash          string
}

// previewDecodeSlots 限制并发进行全像素解码的协程上限为 2，防止并发大图解码造成内存突增。
var previewDecodeSlots = make(chan struct{}, 2)

// renderPreviews 执行安全图片解码与预览渲染：先仅解析图片头限制总像素 ≤ 40MP 并校验方向/非动图，
// 获取并发解码槽位后再解码全像素，产出长边 320px 缩略图、1280px 中等图及 BlurHash。
func renderPreviews(ctx context.Context, f io.ReaderAt, n int64) (out previewImages, ok bool) {
	// 仅读取头部元信息校验格式与像素总数上限（4000 万像素），避免解码恶意超大尺寸图片耗尽内存。
	cfg, format, e := image.DecodeConfig(io.NewSectionReader(f, 0, n))
	if e != nil || (format != "jpeg" && format != "png") || cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > 40000000/cfg.Height {
		return out, false
	}
	orientation, ok := previewOrientation(f, n, format)
	if !ok {
		return out, false
	}
	// 等待解码并发槽位，同时响应请求上下文取消。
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

// previewAlphabet 为 BlurHash 规范定义的 83 进制编码字符表。
const previewAlphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~"

// encodePreviewHash 按 BlurHash 规范对缩放后的 RGBA 图像执行 4x3（xComp=4, yComp=3）2D-DCT 编码，
// 固定输出 28 字符的 Base83 哈希串（1 位尺寸标志 + 1 位最大 AC 量化值 + 4 位 DC + 11*2 位 AC）。
func encodePreviewHash(img *image.RGBA) string {
	// 预构建 sRGB 8-bit 通道值到线性光空间的查找表，避免在嵌套像素循环内重复幂运算。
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
	// 计算 4x3 共 12 组 RGB DCT 系数（coeff[0] 为 DC 均值，其余 11 组为 AC 频域分量）并记录最大 AC 幅值。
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
	// 写入尺寸标志 21 = (4-1) + (3-1)*9、最大 AC 量化因子 q，以及 sRGB 打包后的 DC 与各非线性量化 AC 分量。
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
