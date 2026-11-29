package server

import (
	"cmp"
	"context"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"
)

type searchSources interface {
	VisitSearch(context.Context, int64, string, string, string, func(id, primary, alternate string, public bool)) error
}
type searchHistory interface {
	SaveSearch(context.Context, int64, string, string) error
	VisitSearchHistory(context.Context, int64, string, string, int, func(key, display, stamp string)) error
	DeleteSearchHistory(context.Context, int64, string, bool) (int64, error)
}
type searchTrends interface {
	RecordSearchEvent(context.Context, string, string, string) error
	RankSearchTerms(context.Context, string, int, func(kind, id string) (func(term string) bool, error)) ([]map[string]any, error)
}

type searchRange struct {
	Start int `json:"start"`
	End   int `json:"end"`
}
type searchHit struct {
	ID         string        `json:"id"`
	Label      string        `json:"label"`
	Highlights []searchRange `json:"highlights"`
}
type rankedSearchHit struct {
	pos searchPosition
	hit searchHit
}
type searchPage struct {
	Sections map[string][]searchHit `json:"sections"`
	Counts   map[string]int         `json:"counts"`
}
type searchSuggestion struct {
	Text       string        `json:"text"`
	Highlights []searchRange `json:"highlights"`
}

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

func comparePositions(a, b searchPosition) int {
	idOrder := strings.Compare(a.id, b.id)
	if a.kind != "tags" {
		idOrder = cmp.Or(cmp.Compare(len(a.id), len(b.id)), idOrder)
	}
	return cmp.Or(cmp.Compare(slices.Index(searchKinds, a.kind), slices.Index(searchKinds, b.kind)), cmp.Compare(a.class, b.class), idOrder)
}

// Keep one global page plus its lookahead. The repository yields one row per
// visible identity, including both eligible user fields in priority order.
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
			label, class := matchSearchLabel(primary, q.term)
			if alt, c := matchSearchLabel(alternate, q.term); c < class {
				label, class = alt, c
			}
			if class == 3 {
				return
			}
			pos := searchPosition{kind: kind, id: id, class: class}
			page.Counts[kind]++
			if isPublic && (public == nil || comparePositions(pos, *public) < 0) {
				public = &pos
			}
			if q.after != nil && comparePositions(pos, *q.after) <= 0 {
				return
			}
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
