package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

const knowledgeDocKind = "group_knowledge_doc"
const knowledgeDocCapability = "group-knowledge-doc-v1"
const knowledgeDocCapabilityHeader = "X-Neko-Knowledge-Capability"
const knowledgeDocCategory = "group-knowledge-document"

type knowledgeDocReference struct {
	Kind     string `json:"kind"`
	GroupID  int64  `json:"group_id"`
	DocID    int64  `json:"doc_id"`
	Revision int64  `json:"revision"`
	Version  string `json:"version"`
}

func (c knowledgeCandidate) docReference() knowledgeDocReference {
	return knowledgeDocReference{c.Kind, c.GroupID, c.ID, c.Revision, c.Version}
}

func (c knowledgeCandidate) MarshalJSON() ([]byte, error) {
	if c.Kind == knowledgeDocKind {
		return json.Marshal(c.docReference())
	}
	type legacy knowledgeCandidate
	return json.Marshal(legacy(c))
}

func (c knowledgeCitation) MarshalJSON() ([]byte, error) {
	if c.Kind == knowledgeDocKind {
		return json.Marshal(c.reference().docReference())
	}
	type legacy knowledgeCitation
	return json.Marshal(legacy(c))
}

func (c knowledgeCitation) reference() knowledgeCandidate {
	ref := knowledgeCandidate{Kind: c.Kind, ID: c.ID, Version: c.Version}
	if c.Kind == knowledgeDocKind {
		ref.GroupID, ref.Revision = c.GroupID, c.Revision
	}
	return ref
}

func (s knowledgeSource) reference() knowledgeCandidate {
	ref := knowledgeCandidate{Kind: s.Kind, ID: s.ID, Version: s.Version}
	if s.Kind == knowledgeDocKind {
		ref.GroupID, ref.Revision = s.GroupID, s.Revision
	}
	return ref
}

func knowledgeDocumentVersion(group, id, revision int64, title, content string) string {
	hash := sha256.New()
	var size [4]byte
	for _, part := range []string{"neko-group-knowledge-doc-v1", strconv.FormatInt(group, 10), strconv.FormatInt(id, 10), strconv.FormatInt(revision, 10), title, content} {
		binary.BigEndian.PutUint32(size[:], uint32(len(part)))
		hash.Write(size[:])
		hash.Write([]byte(part))
	}
	return hex.EncodeToString(hash.Sum(nil))
}

const knowledgeDocumentRead = `SELECT d.doc_id,d.group_id,d.revision,d.title,d.content
FROM n_group_knowledge_docs d
JOIN n_groups g ON g.group_id=d.group_id AND g.is_active=1 AND g.is_deleted=0
JOIN n_group_members gm ON gm.group_id=d.group_id AND gm.user_id=:viewer_id AND gm.status='active'
JOIN n_users u ON u.user_id=gm.user_id AND u.is_active=1 AND u.status='active'
WHERE d.group_id=:group_id AND DBMS_LOB.GETLENGTH(d.content) BETWEEN 1 AND 65536`

func readKnowledgeDocuments(ctx context.Context, q knowledgeQueryer, viewer, group int64, statement string, binds ...any) ([]knowledgeSource, error) {
	args := append([]any{sql.Named("viewer_id", viewer), sql.Named("group_id", group)}, binds...)
	rows, err := q.QueryContext(ctx, statement, args...)
	if err != nil {
		return nil, errSessionStore
	}
	defer rows.Close()
	var result []knowledgeSource
	for rows.Next() {
		source := knowledgeSource{Kind: knowledgeDocKind}
		var content string
		err := rows.Scan(&source.ID, &source.GroupID, &source.Revision, &source.Title, &content)
		if err != nil || source.GroupID != group || !validKnowledgeID(source.ID) || !validKnowledgeID(source.Revision) ||
			!utf8.ValidString(source.Title) || !utf8.ValidString(content) || len(source.Title) == 0 || len(source.Title) > 256 || len(content) == 0 || len(content) > 65536 {
			return nil, errSessionStore
		}
		source.Version = knowledgeDocumentVersion(group, source.ID, source.Revision, source.Title, content)
		source.Content = source.Title + "\n" + content
		result = append(result, source)
	}
	if rows.Err() != nil || rows.Close() != nil {
		return nil, errSessionStore
	}
	return result, nil
}

type knowledgeDocumentApproval struct {
	Binding    string       `json:"service_binding_id"`
	Generation string       `json:"approval_generation"`
	Purpose    string       `json:"purpose"`
	Category   string       `json:"data_category"`
	Categories []string     `json:"data_categories"`
	Groups     []int64      `json:"group_ids"`
	Model      ai.Selection `json:"selection"`
}

type knowledgeDocumentRun struct {
	approved    knowledgeDocumentApproval
	current     func() (knowledgeDocumentApproval, error)
	credential  func(string) (string, error)
	selectedKey string
	group       int64
	indexed     bool
}

type knowledgeDocumentRunKey struct{}
type knowledgeDocumentSessionKey struct{}

type knowledgeDocumentSession struct {
	store  translationSessionStore
	claims auth.Claims
}

func currentKnowledgeDocumentRun(ctx context.Context) *knowledgeDocumentRun {
	run, _ := ctx.Value(knowledgeDocumentRunKey{}).(*knowledgeDocumentRun)
	return run
}

func knowledgeDocumentRequestEnabled(r *http.Request) bool {
	return slices.Equal(r.Header.Values(knowledgeDocCapabilityHeader), []string{knowledgeDocCapability}) &&
		(knowledgeDocumentHistoryConfigured() ||
			os.Getenv("AI_B23_KNOWLEDGE_DOC_RETRIEVAL") != "")
}

func knowledgeDocumentHistoryConfigured() bool {
	return os.Getenv("AI_B23_KNOWLEDGE_DOC_HISTORY_COMPATIBLE") == knowledgeDocCapability
}

func knowledgeDocumentRetrievalConfigured(mode string) bool {
	return mode == "same-group-oracle" || mode == "same-group-index"
}

func allowsKnowledgeDocumentPreflight(path, method string) bool {
	if !knowledgeDocumentHistoryConfigured() {
		return false
	}
	rest, ok := strings.CutPrefix(path, aiConversationPrefix+"/")
	if !ok {
		return false
	}
	rawID, operation, ok := strings.Cut(rest, "/")
	if !ok {
		return false
	}
	id, err := url.PathUnescape(rawID)
	if err != nil || !conversationUUID.MatchString(id) {
		return false
	}
	return (method == http.MethodGet && operation == "messages") ||
		(method == http.MethodPost && operation == "knowledge-generate" &&
			knowledgeDocumentRetrievalConfigured(os.Getenv("AI_B23_KNOWLEDGE_DOC_RETRIEVAL")))
}

func knowledgeDocumentHistoryEnabled(ctx context.Context) bool {
	_, ok := ctx.Value(knowledgeDocumentSessionKey{}).(knowledgeDocumentSession)
	return ok && knowledgeDocumentHistoryConfigured()
}

func (run *knowledgeDocumentRun) allows(kind string) bool {
	switch kind {
	case knowledgeDocKind:
		return slices.Contains(run.approved.Categories, knowledgeDocCategory)
	case "group_post":
		return slices.Contains(run.approved.Categories, "group-post")
	case "group_comment":
		return slices.Contains(run.approved.Categories, "group-comment")
	default:
		return false
	}
}

func prepareKnowledgeDocumentRun(ctx context.Context, group int64, selection ai.Selection, credential func(string) (string, error)) (context.Context, error) {
	mode := os.Getenv("AI_B23_KNOWLEDGE_DOC_RETRIEVAL")
	_, optedIn := ctx.Value(knowledgeDocumentSessionKey{}).(knowledgeDocumentSession)
	if !optedIn || mode == "" {
		return ctx, nil
	}
	if !knowledgeDocumentHistoryEnabled(ctx) || !knowledgeDocumentRetrievalConfigured(mode) || !validKnowledgeID(group) {
		return ctx, errKnowledgeProvider
	}
	path := os.Getenv("AI_B23_KNOWLEDGE_DOC_GENERATION_APPROVAL_FILE")
	current := func() (knowledgeDocumentApproval, error) { return readKnowledgeDocumentApproval(path) }
	approved, err := current()
	if err != nil || !reflect.DeepEqual(approved.Model, selection) || !slices.Contains(approved.Groups, group) {
		return ctx, errKnowledgeProvider
	}
	run := &knowledgeDocumentRun{approved: approved, current: current, credential: credential, group: group, indexed: mode == "same-group-index"}
	if selection.APIKeyEnv != nil {
		if credential == nil {
			return ctx, errKnowledgeProvider
		}
		run.selectedKey, err = credential(*selection.APIKeyEnv)
		if err != nil || run.selectedKey == "" || strings.ContainsFunc(run.selectedKey, func(r rune) bool { return r < 0x21 || r > 0x7e }) {
			return ctx, errKnowledgeProvider
		}
	}
	return context.WithValue(ctx, knowledgeDocumentRunKey{}, run), nil
}

type knowledgeDocumentDispatchKey struct{}

func readKnowledgeDocumentApproval(path string) (knowledgeDocumentApproval, error) {
	var approved knowledgeDocumentApproval
	if !filepath.IsAbs(path) {
		return approved, errKnowledgeProvider
	}
	raw := readAIModelConfigBytes(path)
	if _, ok := ai.DecodeScalarJSON(raw, 12); !ok || hasTooManyJSONMembers(raw, 6) {
		return approved, errKnowledgeProvider
	}
	decoder := json.NewDecoder(strings.NewReader(string(raw)))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&approved) != nil || !translationDeploymentID.MatchString(approved.Binding) ||
		!translationDeploymentID.MatchString(approved.Generation) || approved.Purpose != "knowledge_answer" ||
		len(approved.Groups) == 0 || len(approved.Groups) > 256 {
		return approved, errKnowledgeProvider
	}
	if approved.Category == knowledgeDocCategory && approved.Categories == nil {
		approved.Categories = []string{knowledgeDocCategory}
	} else if approved.Category != "" || len(approved.Categories) == 0 || len(approved.Categories) > 3 {
		return approved, errKnowledgeProvider
	}
	slices.Sort(approved.Categories)
	for i, category := range approved.Categories {
		if (category != knowledgeDocCategory && category != "group-post" && category != "group-comment") ||
			i > 0 && category == approved.Categories[i-1] {
			return approved, errKnowledgeProvider
		}
	}
	slices.Sort(approved.Groups)
	for i, id := range approved.Groups {
		if !validKnowledgeID(id) || i > 0 && id == approved.Groups[i-1] {
			return approved, errKnowledgeProvider
		}
	}
	return approved, nil
}

func (run *knowledgeDocumentRun) verify(ctx context.Context, tx *sql.Tx) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	session, ok := ctx.Value(knowledgeDocumentSessionKey{}).(knowledgeDocumentSession)
	if !ok {
		return errKnowledgeProvider
	}
	if tx != nil {
		if err := requireKnowledgeDocSession(ctx, tx, session.claims); err != nil {
			return err
		}
	} else {
		if err := checkTranslationSession(ctx, session.store, session.claims); err != nil {
			return err
		}
	}
	current, err := run.current()
	if err != nil || !reflect.DeepEqual(run.approved, current) || !slices.Contains(current.Groups, run.group) {
		return errKnowledgeProvider
	}
	if current.Model.APIKeyEnv != nil {
		key, err := run.credential(*current.Model.APIKeyEnv)
		if err != nil || key != run.selectedKey {
			return errKnowledgeProvider
		}
	}
	return nil
}
