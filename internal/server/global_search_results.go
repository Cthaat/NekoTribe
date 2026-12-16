// 本文件定义全局搜索的数据源/历史/热搜接口与结果结构，并实现内存侧匹配分级、全序分页、高亮计算及热搜源复核。
// 下游从 Oracle 流式消费通过可见性初筛的候选行，按精确/前缀/包含分级与确定性全序维护单页加探路结果集。
package server

import (
	"cmp"
	"context"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"
)

// searchSources 抽象多实体候选行流式检索能力（Oracle 实现）。
type searchSources interface {
	VisitSearch(context.Context, int64, string, string, string, func(id, primary, alternate string, public bool)) error
}

// searchHistory 抽象用户搜索历史的保存、游标分页读取与删除能力。
type searchHistory interface {
	SaveSearch(context.Context, int64, string, string) error
	VisitSearchHistory(context.Context, int64, string, string, int, func(key, display, stamp string)) error
	DeleteSearchHistory(context.Context, int64, string, bool) (int64, error)
}

// searchTrends 抽象热搜事件记录与基于实时可见性回调的热词排行能力（Redis 实现）。
type searchTrends interface {
	RecordSearchEvent(context.Context, string, string, string) error
	RankSearchTerms(context.Context, string, int, func(kind, id string) (func(term string) bool, error)) ([]map[string]any, error)
}

// searchRange 表示展示文本中按 Unicode rune 计数的左闭右开高亮区间 [Start, End)。
type searchRange struct {
	Start int `json:"start"`
	End   int `json:"end"`
}

// searchHit 表示单条命中的搜索实体摘要及其高亮位置列表。
type searchHit struct {
	ID         string        `json:"id"`
	Label      string        `json:"label"`
	Highlights []searchRange `json:"highlights"`
}

// rankedSearchHit 绑定结果条目与其全序分页定位锚点，用于内存有序插入与截断。
type rankedSearchHit struct {
	pos searchPosition
	hit searchHit
}

// searchPage 封装综合搜索返回的分实体命中列表与各实体总命中计数。
type searchPage struct {
	Sections map[string][]searchHit `json:"sections"`
	Counts   map[string]int         `json:"counts"`
}

// searchSuggestion 表示单条前缀联想文本及其高亮区间。
type searchSuggestion struct {
	Text       string        `json:"text"`
	Highlights []searchRange `json:"highlights"`
}

// searchHighlights 在折叠后的 label 中提取所有不重叠命中的 term 区间，偏移量以 rune 为单位以匹配前端字符索引。
func searchHighlights(label, term string) []searchRange {
	var spans []searchRange
	offset := 0
	rest := searchFold(label)
	width := utf8.RuneCountInString(term)
	for term != "" {
		before, tail, found := strings.Cut(rest, term)
		if !found {
			break
		}
		offset += utf8.RuneCountInString(before)
		spans = append(spans, searchRange{offset, offset + width})
		offset += width
		rest = tail
	}
	return spans
}
// matchSearchLabel 对候选展示文本做 NFC 规范化与 ASCII 折叠，返回规范文本及匹配等级（0=全等，1=前缀，2=包含，3=未命中）。
func matchSearchLabel(label, key string) (string, int) {
	label = searchNFC(label)
	folded := searchFold(label)
	switch {
	case folded == key:
		return label, 0
	case strings.HasPrefix(folded, key):
		return label, 1
	case strings.Contains(folded, key):
		return label, 2
	}
	return label, 3
}

// comparePositions 定义搜索结果的全序比较：先比实体类型顺序，再比匹配等级，最后比 ID（非标签先比位数实现数值升序）。
func comparePositions(a, b searchPosition) int {
	idOrder := strings.Compare(a.id, b.id)
	if a.kind != "tags" {
		idOrder = cmp.Or(cmp.Compare(len(a.id), len(b.id)), idOrder)
	}
	return cmp.Or(cmp.Compare(slices.Index(searchKinds, a.kind), slices.Index(searchKinds, b.kind)), cmp.Compare(a.class, b.class), idOrder)
}

// Keep one global page plus its lookahead. The repository yields one row per
// visible identity, including both eligible user fields in priority order.
// search 遍历请求的实体类型，完成精确 NFC 匹配计数、追踪最靠前的公开命中源（用于热搜上报）并生成单页有序结果与下一页游标。
func (q searchRequest) search(ctx context.Context, s searchSources, viewer int64) (searchPage, *searchPosition, *searchPosition, error) {
	page := searchPage{map[string][]searchHit{}, map[string]int{}}
	var top []rankedSearchHit
	var public *searchPosition
	for _, kind := range searchKinds {
		page.Sections[kind] = []searchHit{}
		page.Counts[kind] = 0
		if q.kind != "all" && q.kind != kind {
			continue
		}
		err := s.VisitSearch(ctx, viewer, kind, q.term, "", func(id, primary, alternate string, isPublic bool) {
			// 主字段与备选字段（如用户的 username/display_name）均参与匹配，仅当备选字段匹配等级更优时才替换。
			label, class := matchSearchLabel(primary, q.term)
			if alt, c := matchSearchLabel(alternate, q.term); c < class {
				label, class = alt, c
			}
			if class == 3 {
				return
			}
			pos := searchPosition{kind: kind, id: id, class: class}
			page.Counts[kind]++
			// 记录全局序最靠前的公开命中实体，作为首页热搜事件的公开来源凭证。
			if isPublic && (public == nil || comparePositions(pos, *public) < 0) {
				public = &pos
			}
			// 跳过不晚于当前游标位置的条目，实现无漂移向后翻页。
			if q.after != nil && comparePositions(pos, *q.after) <= 0 {
				return
			}
			// 仅维护最多 limit+1 条有序候选（多出的 1 条用于探测是否存在下一页）。
			i := sort.Search(len(top), func(i int) bool { return comparePositions(top[i].pos, pos) >= 0 })
			if i > q.limit {
				return
			}
			top = slices.Insert(top, i, rankedSearchHit{pos, searchHit{ID: id, Label: label}})
			top = top[:min(len(top), q.limit+1)]
		})
		if err != nil {
			return page, nil, nil, err
		}
	}
	var next *searchPosition
	if len(top) > q.limit {
		top = top[:q.limit]
		next = &top[len(top)-1].pos
	}
	for _, entry := range top {
		entry.hit.Highlights = searchHighlights(entry.hit.Label, q.term)
		kind := entry.pos.kind
		page.Sections[kind] = append(page.Sections[kind], entry.hit)
	}
	return page, next, public, nil
}

// suggestions 从全部可见实体中收集以查询词为前缀的展示文本，按折叠键去重并保留前 limit 条字典序最小的建议。
func (q searchRequest) suggestions(ctx context.Context, s searchSources, viewer int64) ([]searchSuggestion, error) {
	// Exact is a prefix of every other eligible key and sorts first.
	keys := []string{}
	labels := map[string]string{}
	for _, kind := range searchKinds {
		err := s.VisitSearch(ctx, viewer, kind, q.term, "", func(_, primary, alternate string, _ bool) {
			for _, raw := range []string{primary, alternate} {
				display := searchNFC(raw)
				key := searchFold(display)
				if !strings.HasPrefix(key, q.term) {
					continue
				}
				i, found := slices.BinarySearch(keys, key)
				if found {
					labels[key] = min(labels[key], display)
					continue
				}
				if i >= q.limit {
					continue
				}
				keys = slices.Insert(keys, i, key)
				labels[key] = display
				if len(keys) > q.limit {
					delete(labels, keys[q.limit])
					keys = keys[:q.limit]
				}
			}
		})
		if err != nil {
			return nil, err
		}
	}
	result := make([]searchSuggestion, 0, len(keys))
	for _, key := range keys {
		label := labels[key]
		result = append(result, searchSuggestion{label, searchHighlights(label, q.term)})
	}
	return result, nil
}

// A trend source is eligible only while it still matches publicly and for
// this viewer. Load both visible fields once for all terms sharing an ID.
// searchSourceMatcher 供热搜排行回查单个来源实体是否仍公开且对当前查看者可见，返回可复用判断该实体包含哪些热词的闭包。
func searchSourceMatcher(ctx context.Context, s searchSources, viewer int64, kind, id string) (func(string) bool, error) {
	if !slices.Contains(searchKinds, kind) || !validSearchID(kind, id) {
		return nil, nil
	}
	var matches func(string) bool
	err := s.VisitSearch(ctx, viewer, kind, "", id, func(actual, primary, alternate string, public bool) {
		if public && actual == id {
			a, b := searchFold(searchNFC(primary)), searchFold(searchNFC(alternate))
			matches = func(term string) bool {
				return validSearchTerm(term) && (strings.Contains(a, term) || strings.Contains(b, term))
			}
		}
	})
	return matches, err
}
