package server

import (
	"database/sql"
	"encoding/json"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"golang.org/x/text/unicode/norm"
)

type lexicalRules struct {
	MaxQueryBytes int
	MaxTokens     int
	MaxLimit      int
	Stop          []string
	SQL           []string
	TermScore     string
}

var documentRules = func() lexicalRules {
	var rules lexicalRules
	if err := json.Unmarshal(contracts.DocumentLexicalRules(), &rules); err != nil {
		panic(err)
	}
	return rules
}()

var lexicalStop = regexp.MustCompile(strings.Join(documentRules.Stop, "|"))
var lexicalWords = regexp.MustCompile(`[a-z0-9]+|[㐀-䶿一-鿿]+`)

func documentTerms(input string) (string, []string) {
	if len(input) > documentRules.MaxQueryBytes || !utf8.ValidString(input) ||
		strings.IndexFunc(input, func(r rune) bool { return r < 32 || r == 127 }) >= 0 {
		return "", nil
	}
	folded := norm.NFKC.String(input)
	if len(folded) > documentRules.MaxQueryBytes {
		return "", nil
	}
	phrase := strings.Trim(strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' {
			return r + ('a' - 'A')
		}
		return r
	}, folded), " ")
	seen := make(map[string]bool)
	var tokens []string
	add := func(word string) {
		if !seen[word] && len(tokens) < documentRules.MaxTokens {
			seen[word] = true
			tokens = append(tokens, word)
		}
	}
	for _, word := range lexicalWords.FindAllString(lexicalStop.ReplaceAllString(phrase, " "), -1) {
		if word[0] < utf8.RuneSelf {
			add(word)
			continue
		}
		chars := []rune(word)
		for i := 1; i < len(chars); i++ {
			add(string(chars[i-1 : i+1]))
		}
	}
	return phrase, tokens
}

func documentLexicalSQL(input string, limit int) (string, []any) {
	phrase, tokens := documentTerms(input)
	if len(tokens) == 0 || limit < 1 || limit > documentRules.MaxLimit {
		return "", nil
	}
	binds := []any{sql.Named("full_phrase", phrase)}
	var scores, terms []string
	for i, token := range tokens {
		index := strconv.Itoa(i)
		key := "k" + index
		binds = append(binds, sql.Named(key, token))
		terms = append(terms, ", :"+key+" AS "+key)
		scores = append(scores, strings.ReplaceAll(documentRules.TermScore, "@", index))
	}
	query := strings.NewReplacer(
		"#authorized#", knowledgeDocumentRead,
		"#terms#", strings.Join(terms, ""),
		"#scores#", strings.Join(scores, "\n    "),
	).Replace(strings.Join(documentRules.SQL, "\n"))
	return query, append(binds, sql.Named("row_limit", limit))
}
