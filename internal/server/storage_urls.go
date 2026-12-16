// storage_urls.go 负责公开静态存储 URL 策略解析及用户头像链接的规范化重写。
// 兼容历史 /upload 与 /uploads 路径迁移到 /storage，优先拼装 CDN 域名并禁止在公开地址中携带凭据。
package server

import (
	"errors"
	"net"
	"net/url"
	"path"
	"strings"
)

// StorageURLPolicy describes public addresses only; it never opens files.
type StorageURLPolicy struct {
	PublicBase, BaseURL, CDNBaseURL string
	invalidPublicBase               bool
}

// String 与 GoString 对存储 URL 策略脱敏，防止日志输出泄露内部域名或误配凭据。
func (StorageURLPolicy) String() string     { return "StorageURLPolicy [redacted]" }
func (p StorageURLPolicy) GoString() string { return p.String() }

// storageURLConfig 从环境变量读取公开路径前缀、站点 BaseURL 与 CDN 地址，并标记非法的根斜杠或双斜杠前缀。
func storageURLConfig(lookup func(string) (string, bool)) StorageURLPolicy {
	get := func(key string) string { value, _ := lookup(key); return strings.TrimFunc(value, jsTrimSpace) }
	base := strings.ReplaceAll(get("STORAGE_PUBLIC_BASE"), `\`, "/")
	invalidBase := (base != "" && strings.Trim(base, "/") == "") || strings.HasPrefix(base, "//")
	base = strings.TrimRight(base, "/")
	if base == "" {
		base = "/storage"
	} else if !strings.HasPrefix(base, "/") {
		base = "/" + base
	}
	return StorageURLPolicy{PublicBase: base, BaseURL: strings.TrimRight(get("BASE_URL"), "/"), CDNBaseURL: strings.TrimRight(get("STORAGE_CDN_BASE_URL"), "/"), invalidPublicBase: invalidBase}
}

// hasStorageCredentials 检查 BaseURL 或 CDNBaseURL 中是否内嵌 user:pass 凭据，防止公开链接泄密。
func hasStorageCredentials(policy StorageURLPolicy) bool {
	for _, candidate := range []string{policy.BaseURL, policy.CDNBaseURL} {
		if parsed, err := url.Parse(candidate); err == nil && parsed.User != nil {
			password, _ := parsed.User.Password()
			if parsed.User.Username() != "" || password != "" {
				return true
			}
		}
	}
	return false
}

// normalizeStorageKey 清理对象路径分隔符并拒绝向上越级（..），同时保留原始末尾斜杠。
func normalizeStorageKey(value string) (string, error) {
	value = strings.TrimLeft(strings.ReplaceAll(value, `\`, "/"), "/")
	clean := path.Clean(value)
	if clean == "." || clean == ".." || strings.HasPrefix(clean, "../") || strings.Contains(clean, "/../") {
		return "", errors.New("invalid storage path")
	}
	if strings.HasSuffix(value, "/") && !strings.HasSuffix(clean, "/") {
		clean += "/"
	}
	return clean, nil
}

// sameURLOrigin 按协议、主机名及标准默认端口（http=80, https=443）判断两个 URL 是否同源。
func sameURLOrigin(a, b *url.URL) bool {
	if a.Scheme == "" || b.Scheme == "" || a.Host == "" || b.Host == "" || !strings.EqualFold(a.Scheme, b.Scheme) || !strings.EqualFold(a.Hostname(), b.Hostname()) {
		return false
	}
	port := func(u *url.URL) string {
		if u.Port() != "" {
			return u.Port()
		}
		if strings.EqualFold(u.Scheme, "https") {
			return "443"
		}
		if strings.EqualFold(u.Scheme, "http") {
			return "80"
		}
		return ""
	}
	return port(a) == port(b)
}

// normalizeAvatarURL 将数据库存储的头像路径按 StorageURLPolicy 重写为规范公开地址。
// 处理规则：空值与默认头像映射到 default-avatar.png；相对/同源历史前缀（/storage、/uploads、/upload）
// 重写至当前 PublicBase 及优先 CDNBaseURL；第三方外链地址原样保留。
func normalizeAvatarURL(config StorageURLPolicy, input string) (string, error) {
	if config.invalidPublicBase || strings.HasPrefix(config.PublicBase, "//") || config.PublicBase == "/" {
		return "", errors.New("invalid public storage base path")
	}
	if hasStorageCredentials(config) {
		return "", errors.New("public storage URL contains credentials")
	}
	if config.PublicBase == "" {
		config.PublicBase = "/storage"
	}
	value := strings.TrimFunc(input, jsTrimSpace)
	base := config.CDNBaseURL
	if base == "" {
		base = config.BaseURL
	}
	// build 将相对存储键拼接到当前 PublicBase，并在配置了站点/CDN 域名时规范化 Origin（剥离默认端口并支持 IPv6）。
	build := func(key string) (string, error) {
		key, err := normalizeStorageKey(key)
		if err != nil {
			return "", err
		}
		relative := config.PublicBase + "/" + key
		if base == "" {
			return relative, nil
		}
		origin, err := url.Parse(base + "/")
		if err != nil || origin.Scheme == "" || origin.Host == "" {
			return "", errors.New("invalid storage base URL")
		}
		origin.Scheme = strings.ToLower(origin.Scheme)
		host, port := strings.ToLower(origin.Hostname()), origin.Port()
		if (origin.Scheme == "https" && port == "443") || (origin.Scheme == "http" && port == "80") {
			port = ""
		}
		if port != "" {
			origin.Host = net.JoinHostPort(host, port)
		} else if strings.Contains(host, ":") {
			origin.Host = "[" + host + "]"
		} else {
			origin.Host = host
		}
		ref, err := url.Parse(relative)
		if err != nil {
			return "", errors.New("invalid storage URL")
		}
		return origin.ResolveReference(ref).String(), nil
	}
	// 1. 空值或默认头像别名统一指向存储下的 default-avatar.png。
	if value == "" || value == "/default-avatar.png" || value == "default-avatar.png" {
		return build("default-avatar.png")
	}
	// 2. 匹配相对存储前缀（含历史 /uploads/ 与 /upload/）并重写为统一公开地址。
	prefixes := []string{config.PublicBase + "/", "/storage/", "/uploads/", "/upload/"}
	for _, prefix := range prefixes {
		if strings.HasPrefix(value, prefix) {
			return build(strings.TrimPrefix(value, prefix))
		}
	}
	if base == "" {
		return value, nil
	}
	// 3. 完整 URL 仅在与当前 base 同源且命中受管前缀时执行规范化，外部域名头像保持原样。
	parsed, err := url.Parse(value)
	if err != nil {
		return value, nil
	}
	origin, err := url.Parse(base + "/")
	if err != nil || !sameURLOrigin(parsed, origin) {
		return value, nil
	}
	pathname := parsed.EscapedPath()
	for _, prefix := range prefixes {
		if strings.HasPrefix(pathname, prefix) {
			return build(strings.TrimPrefix(pathname, prefix))
		}
	}
	return value, nil
}
