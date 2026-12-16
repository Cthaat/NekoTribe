// login_regions.go 负责解析部署配置的 IP-地域映射表并判断前后两次登录是否跨地区（异地登录）。
// 核心流程：反序列化 JSON 映射表为 loginRegionMap，将前后 IP 规范化后比对两者所属非空地域标签是否不同。
// 关键不变量：规范化规则与 Nuxt/Rust 端完全一致；当任一 IP 为 unknown 或未命中地域表时不触发异地告警。
package server

import (
	"encoding/json"
	"strings"
)

// loginRegionMap 保存规范化 IP 地址到地域标识的映射表。
type loginRegionMap map[string]string

// Match the deployment-local canonical IP snapshot used by Nuxt and Rust.
// parseLoginRegions 解析部署本地的 IP-地域 JSON 快照，配置非法或为空时返回 nil（视为关闭异地检测）。
func parseLoginRegions(value string) loginRegionMap {
	var regions loginRegionMap
	if json.Unmarshal([]byte(value), &regions) != nil {
		return nil
	}
	return regions
}
// changed 比较上次与本次登录 IP 的规范化地域：仅当两个 IP 均有效且映射到不同的非空地域名时返回 true。
func (m loginRegionMap) changed(previous, current string) bool {
	a, b := canonicalClientIP(previous), canonicalClientIP(current)
	if a == "unknown" || b == "unknown" {
		return false
	}
	first, last := strings.TrimSpace(m[a]), strings.TrimSpace(m[b])
	return first != "" && last != "" && first != last
}
