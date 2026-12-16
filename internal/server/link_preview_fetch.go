// link_preview_fetch.go 负责链接预览单跳 HTTP 请求发送与 HTML 元数据（Open Graph / title / meta）解析，供 link_preview.go 调用。
// 核心流程：将 TCP 拨号固定至已校验的公网 IP -> 仅执行单跳无代理/无压缩请求 -> 限长读取 HTML 响应体 -> 流式提取标题、描述与站点名。
// 关键不变量：通过固定拨号 IP 防御 DNS 重绑定（DNS Rebinding），禁用自动跳转和压缩解压防压缩炸弹，并严格受 MaxBodyBytes 与字符上限约束。
package server

import (
	"context"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"unicode"

	"golang.org/x/net/html"
)

// fetchHop 针对单跳已校验目标发起 HTTP GET 请求；遇到 3xx 重定向时返回 Location 交由上层复检，遇到合法 HTML 响应时解析并返回预览结果。
func (s *linkPreviewService) fetchHop(ctx context.Context, target *url.URL, ip netip.Addr) (*linkPreviewResult, string) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target.String(), nil)
	if err != nil {
		return nil, ""
	}
	// 仅请求 HTML/XHTML 且要求不压缩，避免处理二进制响应或解压炸弹。
	request.Header.Set("Accept", "text/html, application/xhtml+xml")
	request.Header.Set("Accept-Encoding", "identity")
	address := net.JoinHostPort(ip.String(), previewDefaultPort(target.Scheme))
	// A fresh direct transport pins TCP to the checked address. The hostname
	// remains in the request for HTTP Host and Go's normal TLS verification.
	// 构造临时直连 Transport：TCP 强制连向预先校验过的公网 IP 防 DNS 重绑定，同时保留原始域名完成 Host 头与 TLS SNI/证书校验。
	transport := &http.Transport{
		DialContext: func(context.Context, string, string) (net.Conn, error) {
			return s.dial(ctx, "tcp", address)
		},
		DisableCompression:     true,
		DisableKeepAlives:      true,
		MaxResponseHeaderBytes: 64 << 10,
	}
	defer transport.CloseIdleConnections()
	// RoundTrip handles one hop without proxy or redirect policy from a client.
	// 直接调用 RoundTrip 跳过 http.Client 的代理与自动跟随跳转，把重定向校验控制权保留在 preview 循环中。
	response, err := transport.RoundTrip(request)
	if err != nil {
		return nil, ""
	}
	defer response.Body.Close()
	// 捕获标准 3xx 重定向响应并返回 Location，由调用方重新执行 SSRF 安全校验。
	switch response.StatusCode {
	case http.StatusMovedPermanently, http.StatusFound, http.StatusSeeOther,
		http.StatusTemporaryRedirect, http.StatusPermanentRedirect:
		return nil, response.Header.Get("Location")
	}
	// 仅接受无非 identity 编码、大小未超限的 2xx HTML/XHTML 响应。
	contentType, _, err := mime.ParseMediaType(response.Header.Get("Content-Type"))
	encoding := strings.TrimSpace(strings.Join(response.Header.Values("Content-Encoding"), ","))
	if response.StatusCode < 200 || response.StatusCode > 299 || err != nil ||
		(contentType != "text/html" && contentType != "application/xhtml+xml") ||
		(encoding != "" && !strings.EqualFold(encoding, "identity")) ||
		response.ContentLength > int64(previewPolicy.MaxBodyBytes) {
		return nil, ""
	}
	// 多读 1 字节用于精准判定分块传输是否超过 MaxBodyBytes，超限则整页丢弃。
	body, err := io.ReadAll(io.LimitReader(response.Body, int64(previewPolicy.MaxBodyBytes)+1))
	if err != nil || len(body) > previewPolicy.MaxBodyBytes {
		return nil, ""
	}
	// 清洗非法 UTF-8 字节后解析文档元信息。
	return parseLinkPreview(target, strings.ToValidUTF8(string(body), "\uFFFD")), ""
}

// parseLinkPreview 使用流式 HTML 分词器提取网页的 Open Graph 与基础标题/描述元数据，并按契约上限截断。
func parseLinkPreview(target *url.URL, body string) *linkPreviewResult {
	tokenizer := html.NewTokenizer(strings.NewReader(body))
	var title strings.Builder
	inTitle := false
	titleFound := false
	values := make(map[string]string, 4)
	// 单趟流式遍历 HTML Token：首个非空 <title> 与首次出现的各 meta 键生效，避免后续重复标签覆盖。
	for token := tokenizer.Next(); token != html.ErrorToken; token = tokenizer.Next() {
		switch token {
		case html.StartTagToken, html.SelfClosingTagToken:
			node := tokenizer.Token()
			switch node.Data {
			case "title":
				inTitle = !titleFound && token == html.StartTagToken
			case "meta":
				key, value := previewMetaAttributes(node)
				switch key {
				case "og:title", "og:description", "description", "og:site_name":
					if values[key] == "" {
						values[key] = value
					}
				}
			}
		case html.TextToken:
			if inTitle {
				title.Write(tokenizer.Text())
			}
		case html.EndTagToken:
			tag, _ := tokenizer.TagName()
			if string(tag) == "title" {
				inTitle, titleFound = false, title.Len() > 0
			}
		}
	}
	// 优先级：og:title > <title>；og:description > description；两者皆空则认为无有效预览。
	pageTitle := limitPreviewText(values["og:title"], previewPolicy.TitleChars)
	if pageTitle == "" {
		pageTitle = limitPreviewText(title.String(), previewPolicy.TitleChars)
	}
	description := limitPreviewText(values["og:description"], previewPolicy.DescriptionChars)
	if description == "" {
		description = limitPreviewText(values["description"], previewPolicy.DescriptionChars)
	}
	if pageTitle == "" && description == "" {
		return nil
	}
	// 仅存在描述而缺失标题或站点名时，以目标域名作为展示兜底。
	if pageTitle == "" {
		pageTitle = limitPreviewText(target.Hostname(), previewPolicy.TitleChars)
	}
	site := limitPreviewText(values["og:site_name"], previewPolicy.SiteNameChars)
	if site == "" {
		site = limitPreviewText(target.Hostname(), previewPolicy.SiteNameChars)
	}
	return &linkPreviewResult{URL: target.String(), Title: pageTitle, Description: description, SiteName: site}
}

// previewMetaAttributes 提取 <meta> 标签的键名（优先 property，回退 name，小写去空白）及经 JS 空白裁剪的 content 值。
func previewMetaAttributes(node html.Token) (string, string) {
	var property, name, content string
	for _, attr := range node.Attr {
		switch attr.Key {
		case "property":
			property = attr.Val
		case "name":
			name = attr.Val
		case "content":
			content = attr.Val
		}
	}
	if property == "" {
		property = name
	}
	return strings.ToLower(strings.TrimSpace(property)), strings.TrimFunc(content, jsTrimSpace)
}

// limitPreviewText 将控制字符与 JS 空白折叠为单空格，并按 Unicode 字符（rune）上限截断，避免截断多字节 UTF-8 序列。
func limitPreviewText(value string, max int) string {
	text := strings.Join(strings.FieldsFunc(value, func(r rune) bool { return jsTrimSpace(r) || unicode.IsControl(r) }), " ")
	count := 0
	for index := range text {
		if count == max {
			return text[:index]
		}
		count++
	}
	return text
}
