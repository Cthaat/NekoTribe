// ai_public_terms_source.go 负责静态公共条款目录（AI-PUBLIC-TERMS-CATALOG）的严格解析、
// 确定性版本哈希计算，以及面向 AI 知识检索的关键词发现（discover）与引用回填（hydrate）。
package server

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

// 公共条款目录解析、检索参数及引用校验失败时的哨兵错误。
var errPublicTermsCatalog = errors.New("invalid public terms catalog")
var errPublicTermsQuery = errors.New("invalid public terms query")
var errPublicTermsReference = errors.New("invalid public terms reference")

// publicTermsReference 表示公共条款知识条目的可序列化引用标识（类型、规范 ID 与版本哈希）。
type publicTermsReference struct {
	Kind    string `json:"kind"`
	ID      int64  `json:"id"`
	Version string `json:"version"`
}

// publicTermsSource 表示经过解析和版本绑定后的单条公共条款知识源记录。
type publicTermsSource struct {
	publicTermsReference
	Key    string   `json:"key"`
	Locale string   `json:"locale"`
	Href   string   `json:"href"`
	Title  string   `json:"title"`
	Blocks []string `json:"blocks"`
}

// termsDocument 对应静态公共条款 JSON 契约中的原始文档结构。
type termsDocument struct {
	Key    string   `json:"key"`
	Locale string   `json:"locale"`
	Href   string   `json:"href"`
	Title  string   `json:"title"`
	Blocks []string `json:"blocks"`
}

// termsTextValid 校验条款标题或正文块为合法 UTF-8、长度不超过 64 KiB 且非纯空白文本。
func termsTextValid(s string) bool {
	return utf8.ValidString(s) && len(s) <= 65536 && strings.TrimFunc(s, jsTrimSpace) != ""
}

// termsVersion 使用域分隔符和长度前缀编码对条款元数据及全部段落计算确定性 SHA-256 版本哈希。
func termsVersion(id int64, d termsDocument) string {
	h := sha256.New()
	h.Write([]byte("neko-ai-terms-v1\x00"))
	fields := []string{strconv.FormatInt(id, 10), d.Key, d.Locale, d.Href, d.Title, strconv.Itoa(len(d.Blocks))}
	fields = append(fields, d.Blocks...)
	for _, field := range fields {
		fmt.Fprintf(h, "%d:", len(field))
		h.Write([]byte(field))
	}
	return hex.EncodeToString(h.Sum(nil))
}

// parsePublicTermsCatalog 严格校验并规范化静态公共条款目录，输出固定顺序的 8 条记录（zh/en × 4 个章节），
// 并为每条记录分配稳定的 1..8 主键与内容版本哈希。
// Parse only the approved static catalog. Authentication and deployment consistency remain caller responsibilities.
func parsePublicTermsCatalog(raw []byte) ([]publicTermsSource, error) {
	// 先限制 JSON 标量结构嵌套深度，抵御恶意畸形负载。
	if _, ok := ai.DecodeScalarJSON(raw, 8); !ok {
		return nil, errPublicTermsCatalog
	}
	var pack struct {
		ID        string          `json:"id"`
		Revision  int             `json:"revision"`
		Source    string          `json:"source"`
		Documents []termsDocument `json:"documents"`
	}
	// 强制要求目录标识、修订号、来源路径及文档总数完全匹配已批准契约。
	if json.Unmarshal(raw, &pack) != nil || pack.ID != "AI-PUBLIC-TERMS-CATALOG" || pack.Revision != 1 || pack.Source != "i18n/locales/{locale}.json#auth.terms.sections" || len(pack.Documents) != 8 {
		return nil, errPublicTermsCatalog
	}
	var out []publicTermsSource
	// 按固定的语言与章节矩阵查找唯一匹配项，从而生成独立于输入顺序的规范 ID 序列。
	for li, locale := range []string{"zh", "en"} {
		for i, section := range []string{"acceptance", "accounts", "conduct", "termination"} {
			key, href := "terms."+section, "/"+locale+"/auth/terms#"+section
			var match *termsDocument
			for j := range pack.Documents {
				d := &pack.Documents[j]
				if d.Key == key && d.Locale == locale {
					if match != nil {
						return nil, errPublicTermsCatalog
					}
					match = d
				}
			}
			// conduct 章节固定包含 5 个条款段落，其余章节均固定包含 1 个段落。
			count := 1
			if section == "conduct" {
				count = 5
			}
			if match == nil || match.Href != href || !termsTextValid(match.Title) || len(match.Blocks) != count {
				return nil, errPublicTermsCatalog
			}
			for _, block := range match.Blocks {
				if !termsTextValid(block) {
					return nil, errPublicTermsCatalog
				}
			}
			id := int64(li*4 + i + 1)
			out = append(out, publicTermsSource{publicTermsReference: publicTermsReference{Kind: "terms", ID: id, Version: termsVersion(id, *match)}, Key: key, Locale: locale, Href: href, Title: match.Title, Blocks: append([]string(nil), match.Blocks...)})
		}
	}
	return out, nil
}

// clonePublicTerms 深拷贝 Blocks 切片，防止调用方修改返回的条款记录而污染共享目录。
func clonePublicTerms(src publicTermsSource) publicTermsSource {
	src.Blocks = append([]string(nil), src.Blocks...)
	return src
}

// discoverPublicTerms 在公共条款目录中执行大小写敏感的子串检索，
// 校验查询字符串不含控制字符且结果数不超过 limit（1..20）。
func discoverPublicTerms(catalog []publicTermsSource, query string, limit int) ([]publicTermsSource, error) {
	if !utf8.ValidString(query) || limit < 1 || limit > 20 {
		return nil, errPublicTermsQuery
	}
	term := strings.TrimFunc(query, jsTrimSpace)
	if term == "" || len(term) > 256 || strings.IndexFunc(term, func(r rune) bool { return r <= 0x1f || r == 0x7f }) >= 0 {
		return nil, errPublicTermsQuery
	}
	out := []publicTermsSource{}
	for _, doc := range catalog {
		match := strings.Contains(doc.Title, term)
		for _, block := range doc.Blocks {
			match = match || strings.Contains(block, term)
		}
		if match {
			out = append(out, clonePublicTerms(doc))
			if len(out) == limit {
				break
			}
		}
	}
	return out, nil
}

// hydratePublicTerms 根据调用方提供的条款引用列表回填完整条款内容：
// 拒绝超过 20 项、类型不匹配、格式非法或包含重复 ID 的引用请求，且仅返回 ID 与 Version 同时命中的条目。
func hydratePublicTerms(catalog []publicTermsSource, refs []publicTermsReference) ([]publicTermsSource, error) {
	if len(refs) > 20 {
		return nil, errPublicTermsReference
	}
	seen := map[int64]bool{}
	out := []publicTermsSource{}
	for _, ref := range refs {
		if ref.Kind != "terms" || !validKnowledgeID(ref.ID) || !knowledgeVersion.MatchString(ref.Version) || seen[ref.ID] {
			return nil, errPublicTermsReference
		}
		seen[ref.ID] = true
		for _, row := range catalog {
			if row.ID == ref.ID && row.Version == ref.Version {
				out = append(out, clonePublicTerms(row))
				break
			}
		}
	}
	return out, nil
}
