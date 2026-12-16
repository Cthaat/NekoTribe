// b23_knowledge_evidence.go 实现 B2.3 群组知识文档在 AI 知识问答检索与引用中的证据接入层：
// 包含知识文档引用 JSON 契约适配、长度前缀防碰撞内容指纹、成员权限受控的 Oracle 检索读取、
// 客户端能力头协商与 CORS 预检放行，以及基于外部审批单的运行期上下文构建与阶段重验。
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

// B2.3 知识文档证据类型、客户端能力协商标识、请求头名与审批数据分类常量。
const knowledgeDocKind = "group_knowledge_doc"
const knowledgeDocCapability = "group-knowledge-doc-v1"
const knowledgeDocCapabilityHeader = "X-Neko-Knowledge-Capability"
const knowledgeDocCategory = "group-knowledge-document"

// knowledgeDocReference 定义知识文档在候选证据与最终引用中的专属 JSON 序列化格式（含 group_id、doc_id、revision）。
type knowledgeDocReference struct {
	Kind     string `json:"kind"`
	GroupID  int64  `json:"group_id"`
	DocID    int64  `json:"doc_id"`
	Revision int64  `json:"revision"`
	Version  string `json:"version"`
}

// docReference 将知识文档候选项转换为带群组与版本号字段的引用结构体。
func (c knowledgeCandidate) docReference() knowledgeDocReference {
	return knowledgeDocReference{c.Kind, c.GroupID, c.ID, c.Revision, c.Version}
}

// MarshalJSON 对知识文档类候选项输出 knowledgeDocReference，其余旧类型通过类型别名规避递归序列化。
func (c knowledgeCandidate) MarshalJSON() ([]byte, error) {
	if c.Kind == knowledgeDocKind {
		return json.Marshal(c.docReference())
	}
	type legacy knowledgeCandidate
	return json.Marshal(legacy(c))
}

// MarshalJSON 对知识文档类引用输出 knowledgeDocReference，保持非文档证据兼容既有字段结构。
func (c knowledgeCitation) MarshalJSON() ([]byte, error) {
	if c.Kind == knowledgeDocKind {
		return json.Marshal(c.reference().docReference())
	}
	type legacy knowledgeCitation
	return json.Marshal(legacy(c))
}

// reference 提取引用的归一化候选键，用于去重与比对；仅知识文档保留 GroupID 与 Revision。
func (c knowledgeCitation) reference() knowledgeCandidate {
	ref := knowledgeCandidate{Kind: c.Kind, ID: c.ID, Version: c.Version}
	if c.Kind == knowledgeDocKind {
		ref.GroupID, ref.Revision = c.GroupID, c.Revision
	}
	return ref
}

// reference 提取证据源的归一化候选键，便于与模型返回的引用集合对齐校验。
func (s knowledgeSource) reference() knowledgeCandidate {
	ref := knowledgeCandidate{Kind: s.Kind, ID: s.ID, Version: s.Version}
	if s.Kind == knowledgeDocKind {
		ref.GroupID, ref.Revision = s.GroupID, s.Revision
	}
	return ref
}

// knowledgeDocumentVersion 对域分隔符、群 ID、文档 ID、版本号、标题与正文逐段写入 4 字节大端长度前缀后求 SHA-256，
// 防止不同字段拼接产生边界歧义，生成可复现的文档证据版本指纹。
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

// knowledgeDocumentRead 通过多表内连接在 SQL 层强制校验：群组活跃未删除、查看者是活跃群成员且用户账户有效。
const knowledgeDocumentRead = `SELECT d.doc_id,d.group_id,d.revision,d.title,d.content
FROM n_group_knowledge_docs d
JOIN n_groups g ON g.group_id=d.group_id AND g.is_active=1 AND g.is_deleted=0
JOIN n_group_members gm ON gm.group_id=d.group_id AND gm.user_id=:viewer_id AND gm.status='active'
JOIN n_users u ON u.user_id=gm.user_id AND u.is_active=1 AND u.status='active'
WHERE d.group_id=:group_id`

// readKnowledgeDocuments 读取指定查看者在目标群组内可见的知识文档，并拼接附加过滤子句 match；
// 扫描每行时校验边界与 UTF-8 合法性，计算内容版本指纹并将标题与正文组合成检索内容。
func readKnowledgeDocuments(ctx context.Context, q knowledgeQueryer, viewer, group int64, match string, binds ...any) ([]knowledgeSource, error) {
	args := append([]any{sql.Named("viewer_id", viewer), sql.Named("group_id", group)}, binds...)
	rows, err := q.QueryContext(ctx, knowledgeDocumentRead+match, args...)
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

// knowledgeDocumentApproval 对应外部审批清单 JSON 结构，限定允许使用知识文档参与生成问答的服务绑定、群组白名单、数据分类与模型配置。
type knowledgeDocumentApproval struct {
	Binding    string       `json:"service_binding_id"`
	Generation string       `json:"approval_generation"`
	Purpose    string       `json:"purpose"`
	Category   string       `json:"data_category"`
	Categories []string     `json:"data_categories"`
	Groups     []int64      `json:"group_ids"`
	Model      ai.Selection `json:"selection"`
}

// knowledgeDocumentRun 保存单次 AI 知识问答请求经审批校验后的运行态上下文，并持有热重读审批单与凭据的回调函数。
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

// knowledgeDocumentSession 暂存已认证的会话仓储与令牌声明，供知识生成流程各阶段复用会话活性校验。
type knowledgeDocumentSession struct {
	store  translationSessionStore
	claims auth.Claims
}

// currentKnowledgeDocumentRun 从上下文中提取当前请求激活的知识文档运行态；未启用时返回 nil。
func currentKnowledgeDocumentRun(ctx context.Context) *knowledgeDocumentRun {
	run, _ := ctx.Value(knowledgeDocumentRunKey{}).(*knowledgeDocumentRun)
	return run
}

// knowledgeDocumentRequestEnabled 判断请求头是否精确声明了唯一能力标识且服务端已启用历史兼容或检索模式。
func knowledgeDocumentRequestEnabled(r *http.Request) bool {
	return slices.Equal(r.Header.Values(knowledgeDocCapabilityHeader), []string{knowledgeDocCapability}) &&
		(knowledgeDocumentHistoryConfigured() ||
			os.Getenv("AI_B23_KNOWLEDGE_DOC_RETRIEVAL") != "")
}

// knowledgeDocumentHistoryConfigured 检查服务端是否配置了支持读取含知识文档引用的历史消息。
func knowledgeDocumentHistoryConfigured() bool {
	return os.Getenv("AI_B23_KNOWLEDGE_DOC_HISTORY_COMPATIBLE") == knowledgeDocCapability
}

// knowledgeDocumentRetrievalConfigured 检查知识文档检索模式是否为受支持的同群直查（Oracle）或同群索引模式。
func knowledgeDocumentRetrievalConfigured(mode string) bool {
	return mode == "same-group-oracle" || mode == "same-group-index"
}

// allowsKnowledgeDocumentPreflight 判断 CORS 预检请求对应的路径与方法是否允许携带 X-Neko-Knowledge-Capability 请求头：
// 仅放行有效 UUID 会话下的 GET .../messages 与已启用检索模式时的 POST .../knowledge-generate。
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

// knowledgeDocumentHistoryEnabled 判断当前请求上下文既显式 opt-in 又满足服务端历史兼容开关。
func knowledgeDocumentHistoryEnabled(ctx context.Context) bool {
	_, ok := ctx.Value(knowledgeDocumentSessionKey{}).(knowledgeDocumentSession)
	return ok && knowledgeDocumentHistoryConfigured()
}

// allows 检查审批清单的 data_categories 是否授权当前运行使用指定类型的证据来源。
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

// prepareKnowledgeDocumentRun 在知识生成开始前准备并锁定知识文档运行态：
// 若请求未 opt-in 或未配置检索模式则透明跳过；否则要求历史兼容开启、检索模式合法、审批单精确匹配当前模型选择与目标群组，
// 且若模型配置依赖 API Key 环境变量则预读取并验证为可见 ASCII 字符。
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
		// 拒绝空白、控制字符或非 ASCII 凭据，防止注入 HTTP 请求头。
		if err != nil || run.selectedKey == "" || strings.ContainsFunc(run.selectedKey, func(r rune) bool { return r < 0x21 || r > 0x7e }) {
			return ctx, errKnowledgeProvider
		}
	}
	return context.WithValue(ctx, knowledgeDocumentRunKey{}, run), nil
}

type knowledgeDocumentDispatchKey struct{}

// readKnowledgeDocumentApproval 从绝对路径读取并严格校验审批单 JSON：
// 防嵌套与多余成员、禁止未知字段、验证部署绑定/审批代数/用途标识，并兼容旧单值 data_category 字段，
// 同时对 data_categories 与 group_ids 排序去重及合法性检查。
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
	// 兼容仅填写单字段 data_category="group-knowledge-document" 的审批单，禁止与 data_categories 同时混用。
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

// verify 在检索或生成关键检查点复验运行态仍然合法：
// 检查上下文未取消、在事务内或外部重检用户会话仍有效、热重读审批单确认配置未漂移或被撤回，
// 且模型所使用的 API Key 与初始锁定值完全一致。
func (run *knowledgeDocumentRun) verify(ctx context.Context, tx *sql.Tx) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	session, ok := ctx.Value(knowledgeDocumentSessionKey{}).(knowledgeDocumentSession)
	if !ok {
		return errKnowledgeProvider
	}
	// 若调用方已开启数据库事务则在事务内复验会话，保证与后续读写处于一致视图。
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
