// 本文件提供纯 Go 实现的 PCM/IEEE-Float WAV 音频时长解析器，作为 ffprobe 不可用或未返回时长时的轻量回退方案。
// 上下游交互：被 media_upload.go 在 probeMedia 未解析出 audio/wav 时长时调用 pcmWAVDuration。
// 关键不变量：仅通过 ReadAt 遍历最多 1024 个 RIFF 块头与 16 字节 fmt 头，绝不加载音频采样负载入内存，
// 并严格校验 RIFF 长度边界、块对齐、PCM/Float 编码一致性与字节率关系。
package server

import (
	"encoding/binary"
	"math"
	"os"
)

// pcmWAVDuration reads only RIFF chunk headers and a PCM format prefix. It
// never follows paths in uploaded content or loads the audio payload in memory.
// pcmWAVDuration 解析标准未压缩 PCM（格式码 1）或 IEEE Float（格式码 3）WAV 文件的时长（四舍五入取整秒）；
// 若文件结构异常、存在重复 fmt/data 块或块对齐校验不通过，则返回 nil 交由调用方留空。
func pcmWAVDuration(file *os.File) *float64 {
	info, err := file.Stat()
	if err != nil || info.Size() < 12 {
		return nil
	}
	// 校验 RIFF 容器头与 WAVE 标识，计算 RIFF 声明的逻辑结束偏移并确保不超过实际文件长度。
	var header [12]byte
	if _, err := file.ReadAt(header[:], 0); err != nil || string(header[:4]) != "RIFF" || string(header[8:]) != "WAVE" {
		return nil
	}
	end := int64(binary.LittleEndian.Uint32(header[4:8])) + 8
	if end < 12 || end > info.Size() {
		return nil
	}
	var byteRate uint32
	var blockAlign uint16
	var dataSize int64 = -1
	pos := int64(12)
	// 顺序扫描子块头（上限 1024 个防畸形文件慢循环），遵循 RIFF 规范对奇数长度块跳过 1 字节偶对齐填充。
	for chunks := 0; pos+8 <= end && chunks < 1024; chunks++ {
		var chunk [8]byte
		if _, err := file.ReadAt(chunk[:], pos); err != nil {
			return nil
		}
		size := int64(binary.LittleEndian.Uint32(chunk[4:]))
		start := pos + 8
		if size > end-start || size+(size&1) > end-start {
			return nil
		}
		switch string(chunk[:4]) {
		case "fmt ":
			// 仅接受首个 fmt 块；核验编码类型为 PCM(1)/IEEE-Float(3) 以及 blockAlign、byteRate 与采样参数严格自洽。
			if byteRate != 0 || size < 16 {
				return nil
			}
			var format [16]byte
			if _, err := file.ReadAt(format[:], start); err != nil {
				return nil
			}
			kind := binary.LittleEndian.Uint16(format[0:2])
			channels := binary.LittleEndian.Uint16(format[2:4])
			rate := binary.LittleEndian.Uint32(format[4:8])
			bytes := binary.LittleEndian.Uint32(format[8:12])
			block := binary.LittleEndian.Uint16(format[12:14])
			bits := binary.LittleEndian.Uint16(format[14:16])
			if (kind != 1 && kind != 3) || channels == 0 || rate == 0 || bits == 0 || bits%8 != 0 || uint64(channels)*uint64(bits/8) != uint64(block) || uint64(rate)*uint64(block) != uint64(bytes) {
				return nil
			}
			byteRate = bytes
			blockAlign = block
		case "data":
			// 仅记录唯一 data 块的字节大小而不读取音频负载字节。
			if dataSize >= 0 {
				return nil
			}
			dataSize = size
		}
		pos = start + size + (size & 1)
	}
	// 确认完整遍历至 RIFF 边界、同时存在合法 fmt/data 块且 data 长度为采样帧（blockAlign）整数倍。
	if pos != end || byteRate == 0 || dataSize < 0 || dataSize%int64(blockAlign) != 0 {
		return nil
	}
	seconds := math.Floor(float64(dataSize)/float64(byteRate) + 0.5)
	return &seconds
}
