// media_avif.go 负责从有界前缀字节流中解析 AVIF（ISO BMFF）容器结构并提取主图像的宽高尺寸。
// 核心流程：扫描顶层 Box 找到 meta -> 解析子 Box 获取主项目 ID（pitm）与属性容器（iprp）-> 遍历 ipco/ipma 关联表定位主项目对应的 ispe 属性读取宽高。
// 关键不变量：严格防御畸形或恶意容器（单层 Box 上限 1024、ipma 条目上限 4096、禁止重复关键 Box 与零尺寸），任何越界或结构歧义均直接拒绝。
package server

import "encoding/binary"

// avifBox describes a validated ISO BMFF box inside the bounded prefix.
// avifBox 表示经过边界校验的 ISO BMFF Box，包含 4 字节类型码及剥离头部后的有效载荷切片。
type avifBox struct {
	kind string
	body []byte
}

// avifBoxes 顺序切分同一层级内的所有 ISO BMFF Box，支持 32 位常规长度、64 位扩展长度（size==1）及延伸到结尾（size==0），并限制最多 1024 个 Box。
func avifBoxes(data []byte) ([]avifBox, bool) {
	boxes := make([]avifBox, 0)
	for len(data) > 0 {
		if len(boxes) >= 1024 || len(data) < 8 {
			return nil, false
		}
		size := uint64(binary.BigEndian.Uint32(data[:4]))
		header := uint64(8)
		if size == 1 {
			// size == 1 表示紧随 8 字节头之后有 64 位 largesize 字段。
			if len(data) < 16 {
				return nil, false
			}
			size = binary.BigEndian.Uint64(data[8:16])
			header = 16
		} else if size == 0 {
			// size == 0 表示该 Box 一直延伸至当前缓冲区末尾。
			size = uint64(len(data))
		}
		if size < header || size > uint64(len(data)) {
			return nil, false
		}
		boxes = append(boxes, avifBox{kind: string(data[4:8]), body: data[header:size]})
		data = data[size:]
	}
	return boxes, true
}

// avifDimensions 从 AVIF 文件前缀解析主图像宽高 (width, height, ok)；结构不完整、存在重复定义或宽高非正时返回 false。
func avifDimensions(data []byte) (uint32, uint32, bool) {
	// 第一阶段：遍历顶层 Box 定位 meta（FullBox），并跳过其 4 字节 version+flags 头获取子 Box 区域。
	var meta []byte
	for boxes := 0; len(data) >= 8 && boxes < 1024; boxes++ {
		size, header := uint64(binary.BigEndian.Uint32(data[:4])), uint64(8)
		if size == 1 {
			if len(data) < 16 {
				return 0, 0, false
			}
			size, header = binary.BigEndian.Uint64(data[8:16]), 16
		} else if size == 0 {
			size = uint64(len(data))
		}
		if size < header || size > uint64(len(data)) {
			return 0, 0, false
		}
		if string(data[4:8]) == "meta" {
			if size < header+4 {
				return 0, 0, false
			}
			meta = data[header+4 : size]
			break
		}
		data = data[size:]
	}
	if meta == nil {
		return 0, 0, false
	}
	children, ok := avifBoxes(meta)
	if !ok {
		return 0, 0, false
	}
	// 第二阶段：在 meta 子 Box 中唯一提取主项目标识 pitm（支持 version 0 的 16 位和 version 1 的 32 位 ID）与属性容器 iprp。
	var primary uint32
	var havePrimary bool
	var iprp []byte
	for _, box := range children {
		switch box.kind {
		case "pitm":
			if havePrimary || len(box.body) < 6 {
				return 0, 0, false
			}
			switch box.body[0] {
			case 0:
				primary = uint32(binary.BigEndian.Uint16(box.body[4:6]))
			case 1:
				if len(box.body) < 8 {
					return 0, 0, false
				}
				primary = binary.BigEndian.Uint32(box.body[4:8])
			default:
				return 0, 0, false
			}
			havePrimary = true
		case "iprp":
			if iprp != nil {
				return 0, 0, false
			}
			iprp = box.body
		}
	}
	if !havePrimary || iprp == nil {
		return 0, 0, false
	}
	// 第三阶段：在 iprp 内唯一提取属性定义列表 ipco 与项目-属性关联表 ipma。
	properties, ok := avifBoxes(iprp)
	if !ok {
		return 0, 0, false
	}
	var items []avifBox
	var associations []byte
	for _, box := range properties {
		switch box.kind {
		case "ipco":
			if items != nil {
				return 0, 0, false
			}
			items, ok = avifBoxes(box.body)
			if !ok {
				return 0, 0, false
			}
		case "ipma":
			if associations != nil {
				return 0, 0, false
			}
			associations = box.body
		}
	}
	if len(associations) < 8 || items == nil {
		return 0, 0, false
	}
	// 第四阶段：解析 ipma FullBox 头（version 决定 item_ID 宽度，flags 最低位 wide 决定属性索引占 1 还是 2 字节，条目上限 4096）。
	version := associations[0]
	if version > 1 {
		return 0, 0, false
	}
	wide := associations[3]&1 != 0
	count := binary.BigEndian.Uint32(associations[4:8])
	if count > 4096 {
		return 0, 0, false
	}
	remaining := associations[8:]
	var width, height uint32
	foundPrimary, foundSize := false, false
	// 遍历每个项目的属性关联项：仅当命中唯一主项目 ID 且对应 1-based 属性为 version 0 的 ispe 时读取宽高。
	for i := uint32(0); i < count; i++ {
		idLen := 2
		if version == 1 {
			idLen = 4
		}
		if len(remaining) < idLen+1 {
			return 0, 0, false
		}
		var id uint32
		if version == 1 {
			id = binary.BigEndian.Uint32(remaining[:4])
		} else {
			id = uint32(binary.BigEndian.Uint16(remaining[:2]))
		}
		n := int(remaining[idLen])
		remaining = remaining[idLen+1:]
		if id == primary {
			if foundPrimary {
				return 0, 0, false
			}
			foundPrimary = true
		}
		for j := 0; j < n; j++ {
			var index uint16
			// 属性索引最高位为 essential 标志位，掩码剔除后得到指向 ipco 的 1-based 下标（0 表示无属性）。
			if wide {
				if len(remaining) < 2 {
					return 0, 0, false
				}
				index = binary.BigEndian.Uint16(remaining[:2]) & 0x7fff
				remaining = remaining[2:]
			} else {
				if len(remaining) < 1 {
					return 0, 0, false
				}
				index = uint16(remaining[0] & 0x7f)
				remaining = remaining[1:]
			}
			if id != primary || index == 0 {
				continue
			}
			if int(index) > len(items) {
				return 0, 0, false
			}
			property := items[index-1]
			if property.kind != "ispe" {
				continue
			}
			// ispe（ImageSpatialExtentsProperty）为 FullBox，仅接受 version 0 且主项目不允许重复关联多个 ispe。
			if foundSize || len(property.body) < 12 || property.body[0] != 0 {
				return 0, 0, false
			}
			width = binary.BigEndian.Uint32(property.body[4:8])
			height = binary.BigEndian.Uint32(property.body[8:12])
			foundSize = true
		}
	}
	return width, height, foundPrimary && foundSize && width > 0 && height > 0
}
