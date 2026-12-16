// AI 模型路由器（ai.ModelRouter）的配置加载与文件热更新模块。
// 支持内联 JSON 字符串配置（AIModelConfig）与本地文件定期重载（aiModelFile）两种来源，
// 文件热更新采用 1 秒节流与修订号单调递增切换，确保坏配置或版本回退不会中断已有可用路由。
package server

import (
	"io"
	"os"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

// maxAIModelConfigBytes 限制模型路由配置文件与内联配置的最大体积（64 KiB）。
const maxAIModelConfigBytes = 65536

// aiModelFile 维护基于本地文件的并发安全热加载模型路由器状态。
type aiModelFile struct {
	path      string
	mu        sync.Mutex
	nextCheck time.Time
	active    *ai.ModelRouter
	revision  int64
}

// modelRouter 按优先级获取当前可用的模型路由器：若配置了文件源则走热加载缓存，
// 否则校验内联 JSON 大小并即时构造路由器。
func (c RefreshConfig) modelRouter() (*ai.ModelRouter, error) {
	if c.aiModelFile != nil {
		return c.aiModelFile.load()
	}
	if len(c.AIModelConfig) == 0 || len(c.AIModelConfig) > maxAIModelConfigBytes {
		return nil, ai.ErrInvalidConfiguration
	}
	return ai.NewModelRouter([]byte(c.AIModelConfig))
}

// load 在互斥锁保护下返回最新可用的模型路由器：每 1 秒至多重新读取一次磁盘文件，
// 仅当新配置校验合法且 ConfigurationRevision 严格递增时原子替换 active，否则保留上一次可用快照。
func (s *aiModelFile) load() (*ai.ModelRouter, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if now := time.Now(); !now.Before(s.nextCheck) {
		s.nextCheck = now.Add(time.Second)
		if candidate, revision := readAIModelFile(s.path); candidate != nil && revision > s.revision {
			s.active, s.revision = candidate, revision
		}
	}
	if s.active == nil {
		return nil, ai.ErrInvalidConfiguration
	}
	return s.active, nil
}

// readAIModelFile 读取并解析配置文件，并通过探测基础 knowledge 角色提取配置修订号（同时验证核心路由存在）。
func readAIModelFile(path string) (*ai.ModelRouter, int64) {
	data := readAIModelConfigBytes(path)
	router, err := ai.NewModelRouter(data)
	if err != nil {
		return nil, 0
	}
	selection, err := router.Select("knowledge", nil)
	if err != nil {
		return nil, 0
	}
	return router, selection.ConfigurationRevision
}

// readAIModelConfigBytes 仅接受普通文件，在 64 KiB 上限内读取全部字节并校验 UTF-8 合法性。
func readAIModelConfigBytes(path string) []byte {
	if info, err := os.Stat(path); err != nil || !info.Mode().IsRegular() {
		return nil
	}
	file, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxAIModelConfigBytes+1))
	if err != nil || len(data) > maxAIModelConfigBytes || !utf8.Valid(data) {
		return nil
	}
	return data
}
