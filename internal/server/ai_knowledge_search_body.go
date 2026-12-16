// 知识检索生成（knowledge-generate）请求体解析与通用底层 JSON 安全校验工具。
// 提供顶层重复键检测（hasTooManyJSONMembers）与未配对 UTF-16 代理转义拦截（validJSONSurrogates），
// 供会话、群草稿、视觉描述及知识检索等多个 AI 端点共享，确保输入严格符合 JSON 与 Unicode 规范。
package server

import (
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"unicode/utf8"
)

// errKnowledgeSearchBody 表示知识检索请求体格式、编码或字段约束不合法。
var errKnowledgeSearchBody = errors.New("invalid knowledge search body")

// Count top-level JSON members after syntax validation, without interpreting quoted punctuation.
// hasTooManyJSONMembers 通过轻量级词法状态机统计顶层（depth == 1）未在字符串内的冒号数；
// 当调用方传入反序列化后的 map 长度作为 max 时，可准确拦截 JSON 重复键（重复键会被 Go 静默覆盖但冒号数更多）。
func hasTooManyJSONMembers(raw []byte, max int) bool {
	depth, fields := 0, 0
	inString, escaped := false, false
	for _, c := range raw {
		if inString {
			if escaped {
				escaped = false
			} else if c == '\\' {
				escaped = true
			} else if c == '"' {
				inString = false
			}
		} else if c == '"' {
			inString = true
		} else if c == '{' || c == '[' {
			depth++
		} else if c == '}' || c == ']' {
			depth--
		} else if c == ':' && depth == 1 {
			fields++
			if fields > max {
				return true
			}
		}
	}
	return false
}

// json.Unmarshal replaces unpaired UTF-16 escapes; reject them before decoding.
// validJSONSurrogates 预扫描原始 JSON 字符串中的 \uXXXX 转义，拒绝孤立低代理项（0xDC00-0xDFFF）
// 或未紧跟合法低代理项的高代理项（0xD800-0xDBFF），避免反序列化时被静默替换为 U+FFFD。
func validJSONSurrogates(raw []byte) bool {
	inString := false
	for i := 0; i < len(raw); i++ {
		if !inString {
			if raw[i] == '"' {
				inString = true
			}
			continue
		}
		if raw[i] == '"' {
			inString = false
			continue
		}
		if raw[i] != '\\' {
			continue
		}
		i++
		if i >= len(raw) {
			return false
		}
		if raw[i] != 'u' {
			continue
		}
		if i+4 >= len(raw) {
			return false
		}
		n, err := strconv.ParseUint(string(raw[i+1:i+5]), 16, 16)
		if err != nil {
			return false
		}
		i += 4
		// 单独出现的低代理项非法。
		if n >= 0xdc00 && n <= 0xdfff {
			return false
		}
		// 高代理项后必须紧跟 \uXXXX 且码点落入低代理区间 [0xDC00, 0xDFFF]。
		if n >= 0xd800 && n <= 0xdbff {
			if i+6 >= len(raw) || raw[i+1] != '\\' || raw[i+2] != 'u' {
				return false
			}
			low, err := strconv.ParseUint(string(raw[i+3:i+7]), 16, 16)
			if err != nil || low < 0xdc00 || low > 0xdfff {
				return false
			}
			i += 6
		}
	}
	return true
}

// knowledgeSearchBody 封装知识检索生成接口支持的可选检索短语、技能 ID 与预期消息序列号。
type knowledgeSearchBody struct {
	Phrase           *string
	SkillID          *string
	ExpectedSequence int64
}

// expectedAISequence 校验 JSON 数值形式的乐观锁消息序号为 [1, 9999999999] 范围内的精确整数。
func expectedAISequence(value any) (int64, bool) {
	number, ok := value.(float64)
	if !ok || number < 1 || number > 9999999999 || float64(int64(number)) != number {
		return 0, false
	}
	return int64(number), true
}

// parseKnowledgeSearchBody 解析知识检索请求体：空请求体合法并返回零值结构；
// 非空请求体限制 4096 字节内且最多含 3 个白名单字段（expected_sequence、skill_id、search_phrase）。
func parseKnowledgeSearchBody(raw []byte) (knowledgeSearchBody, error) {
	var input knowledgeSearchBody
	if len(raw) == 0 {
		return input, nil
	}
	if len(raw) > 4096 || !utf8.Valid(raw) || !validJSONSurrogates(raw) {
		return input, errKnowledgeSearchBody
	}
	var value interface{}
	if json.Unmarshal(raw, &value) != nil {
		return input, errKnowledgeSearchBody
	}
	body, ok := value.(map[string]interface{})
	if !ok || len(body) > 3 || hasTooManyJSONMembers(raw, len(body)) {
		return input, errKnowledgeSearchBody
	}
	for key, value := range body {
		if key == "expected_sequence" {
			sequence, valid := expectedAISequence(value)
			if !valid {
				return knowledgeSearchBody{}, errKnowledgeSearchBody
			}
			input.ExpectedSequence = sequence
			continue
		}
		text, ok := value.(string)
		if !ok {
			return knowledgeSearchBody{}, errKnowledgeSearchBody
		}
		switch key {
		case "skill_id":
			if text != "knowledge-answer" {
				return knowledgeSearchBody{}, errKnowledgeSearchBody
			}
			input.SkillID = &text
		case "search_phrase":
			term := strings.TrimFunc(text, jsTrimSpace)
			if term == "" || len(term) > 256 || strings.IndexFunc(term, func(r rune) bool { return r <= 0x1f || r == 0x7f }) >= 0 {
				return knowledgeSearchBody{}, errKnowledgeSearchBody
			}
			input.Phrase = &term
		default:
			return knowledgeSearchBody{}, errKnowledgeSearchBody
		}
	}
	return input, nil
}
