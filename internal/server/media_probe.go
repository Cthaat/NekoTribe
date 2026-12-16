// 本文件负责调用外部 ffprobe 探测上传音视频的分辨率与时长元数据，并解析其 JSON 输出。
// 上下游交互：被 media_upload.go 在识别到受支持的视频或音频 MIME 后调用 probeMedia；
// 若 WAV 文件探测未返回时长，调用方会回退到 media_wav.go 中的 pcmWAVDuration。
// 关键不变量：通过格式白名单、协议白名单、禁用 MOV/MP4 外部引用、8 秒超时、4 并发槽位及 64KiB 输出上限防范恶意媒体攻击。
package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"time"
)

// richMediaMetadata 封装从音视频容器中探测到的可选宽高（像素）与时长（四舍五入秒数）。
type richMediaMetadata struct{ Width, Height, Duration *float64 }

// probeOptions 允许调用方或测试覆写 ffprobe 可执行路径及前置命令行参数。
type probeOptions struct {
	Binary     string
	PrefixArgs []string
}

// mediaProbeSlots 将同时执行的 ffprobe 子进程数量限制为 4，防止并发音视频上传耗尽 CPU/进程资源。
var mediaProbeSlots = make(chan struct{}, 4)

// probeDimension 校验视频流宽高维度必须为正整数且不超过 JS 安全整数上限（2^53-1）。
func probeDimension(value *float64) *float64 {
	if value == nil || *value <= 0 || *value > 9007199254740991 || math.Trunc(*value) != *value {
		return nil
	}
	return value
}

// parseMediaProbe 解析 ffprobe 的 JSON 输出：取首个视频流的宽高，
// 并按 format.duration -> 首视频流 duration -> 首音频流 duration 优先级提取非负时长（四舍五入取整秒）。
func parseMediaProbe(data []byte) (richMediaMetadata, bool) {
	var payload struct {
		Streams []struct {
			CodecType     string `json:"codec_type"`
			Width, Height *float64
			Duration      string `json:"duration"`
		} `json:"streams"`
		Format struct {
			Duration string `json:"duration"`
		} `json:"format"`
	}
	if json.Unmarshal(data, &payload) != nil {
		return richMediaMetadata{}, false
	}
	var result richMediaMetadata
	var videoDuration, audioDuration string
	var videoSeen, audioSeen bool
	for _, stream := range payload.Streams {
		if stream.CodecType == "video" && !videoSeen {
			videoSeen = true
			result.Width, result.Height, videoDuration = probeDimension(stream.Width), probeDimension(stream.Height), stream.Duration
		}
		if stream.CodecType == "audio" && !audioSeen {
			audioSeen = true
			audioDuration = stream.Duration
		}
	}
	duration := payload.Format.Duration
	if duration == "" {
		duration = videoDuration
	}
	if duration == "" {
		duration = audioDuration
	}
	if value, err := strconv.ParseFloat(duration, 64); err == nil && value >= 0 && math.Round(value) <= 9007199254740991 {
		rounded := math.Round(value)
		result.Duration = &rounded
	}
	return result, true
}

// probeOutput 为 ffprobe stdout 提供 64KiB 有界缓冲区，超过上限立即报错并标记 exceeded 防止内存耗尽。
type probeOutput struct {
	data     []byte
	exceeded bool
}

// Write 在未超过 64KiB 上限时追加输出字节，否则置位 exceeded 并中止读取。
func (w *probeOutput) Write(p []byte) (int, error) {
	if len(p) > 65536-len(w.data) {
		w.exceeded = true
		return 0, errors.New("probe output limit")
	}
	w.data = append(w.data, p...)
	return len(p), nil
}

// probeMedia 在严格安全约束下运行 ffprobe 提取音视频元数据；探测失败、超时或不支持的类型均静默降级返回空结果。
func probeMedia(parent context.Context, file *os.File, mimeType string, options probeOptions) richMediaMetadata {
	// 按允许的 MIME 类型显式绑定容器解复用器，拒绝让 ffprobe 自由探测高危或不支持的容器格式。
	var format string
	switch mimeType {
	case "audio/wav":
		format = "wav"
	case "audio/mpeg":
		format = "mp3"
	case "audio/ogg", "video/ogg":
		format = "ogg"
	case "video/mp4":
		format = "mov"
	case "video/webm":
		format = "matroska"
	default:
		return richMediaMetadata{}
	}
	// 单次探测限定 8 秒超时，并排队获取全局并发槽位。
	ctx, cancel := context.WithTimeout(parent, 8*time.Second)
	defer cancel()
	select {
	case mediaProbeSlots <- struct{}{}:
		defer func() { <-mediaProbeSlots }()
	case <-ctx.Done():
		return richMediaMetadata{}
	}
	// 探测前后均将文件指针归零，确保不影响调用方后续读取或发布。
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return richMediaMetadata{}
	}
	defer func() { _, _ = file.Seek(0, io.SeekStart) }()
	binary := options.Binary
	if binary == "" {
		binary = os.Getenv("FFPROBE_PATH")
	}
	if binary == "" {
		binary = "ffprobe"
	}
	// 按操作系统选择最安全的输入方式与最小协议白名单（Linux 利用可 seek 的 /proc/self/fd/0，Windows 传入暂存绝对路径）。
	input, protocols := "pipe:0", "pipe"
	switch runtime.GOOS {
	case "linux":
		input, protocols = "/proc/self/fd/0", "file,pipe"
	case "windows":
		// file is opened from the server's multipart staging directory.
		// A local path lets ffprobe seek back to samples after reading a tail index.
		path, err := filepath.Abs(file.Name())
		if err != nil {
			return richMediaMetadata{}
		}
		input, protocols = path, "file"
	}
	args := append([]string(nil), options.PrefixArgs...)
	// 对 MP4/MOV 容器显式禁用外部数据引用（drefs）和绝对路径，防止构造恶意箱体读取服务器本地文件。
	if format == "mov" {
		args = append(args, "-enable_drefs", "0", "-use_absolute_path", "0")
	}
	args = append(args, "-v", "quiet", "-protocol_whitelist", protocols, "-f", format, "-print_format", "json", "-show_format", "-show_streams", "-i", input)
	command := exec.CommandContext(ctx, binary, args...)
	if runtime.GOOS != "windows" {
		command.Stdin = file
	}
	var output probeOutput
	command.Stdout = &output
	command.WaitDelay = time.Second
	if command.Run() != nil || output.exceeded {
		return richMediaMetadata{}
	}
	result, ok := parseMediaProbe(output.data)
	if !ok {
		return richMediaMetadata{}
	}
	return result
}
