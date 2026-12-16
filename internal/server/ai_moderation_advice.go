// ai_moderation_advice.go 负责 AI 审核建议的请求解析、目标内容与条款规则装载、
// 结构化模型推理输出校验、快照漂移复核以及助手消息持久化。
// 核心流程为：解析请求 -> 在只读事务中核验会话/乐观锁/技能并加载文本与图片原料 ->
// 路由模型并校验配额与上下文预算 -> 执行结构化推理与条款防幻觉校验 -> 落库并记录审计。
// 关键不变量：每条建议通过内容摘要、条款代数及 v2 图片版本清单与数据源强绑定，避免基于过期快照展示或反馈。
package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

// moderationModelConfig 定义审核建议的契约配置，包含系统提示词、按目标类型映射的 SQL、
// 结构化输出 JSON Schema 以及启动期抽取的枚举白名单。
type moderationModelConfig struct {
	System         string
	Queries        map[string]string
	ResponseSchema json.RawMessage
	options        map[string][]string
}

// moderationAdviceContract 在进程启动期加载并强校验审核建议契约；
// 必须包含 4 类目标查询以及非空的 risk/recommendation 枚举，否则 panic 阻断异常启动。
var moderationAdviceContract = func() moderationModelConfig {
	var config moderationModelConfig
	if json.Unmarshal(contracts.AIModerationAdvice, &config) != nil || len(config.Queries) != 4 || len(config.ResponseSchema) == 0 {
		panic("invalid moderation advice contract")
	}
	var schema struct {
		Properties map[string]struct{ Enum []string }
	}
	if json.Unmarshal(config.ResponseSchema, &schema) != nil ||
		len(schema.Properties["risk"].Enum) == 0 || len(schema.Properties["recommendation"].Enum) == 0 {
		panic("invalid moderation response schema")
	}
	config.options = map[string][]string{
		"risk":           schema.Properties["risk"].Enum,
		"recommendation": schema.Properties["recommendation"].Enum,
	}
	return config
}()

// errModerationAdviceUnavailable 表示模型配置缺失、上下文超限或推理结果不符合契约时的统一不可用错误。
var errModerationAdviceUnavailable = errors.New("moderation advice unavailable")

// moderationAdviceRequest 表示审核建议接口的规范化入参，含乐观锁序号与是否启用视觉分析标记。
type moderationAdviceRequest struct {
	Kind         string
	ID, Sequence int64
	Locale       string
	SkillID      *string
	Vision       bool
}

// moderationTargetReference 标识被审核的帖子或评论及其内容快照摘要，用于后续漂移检测。
type moderationTargetReference struct {
	Kind    string `json:"target_type"`
	ID      int64  `json:"target_id"`
	PostID  int64  `json:"post_id"`
	GroupID *int64 `json:"group_id"`
	Digest  string `json:"digest"`
}

// moderationOpinion 是模型返回的结构化审核结论。
type moderationOpinion struct {
	Risk           string  `json:"risk"`
	Reason         string  `json:"reason"`
	Recommendation string  `json:"recommendation"`
	RuleIDs        []int64 `json:"rule_ids"`
}

// moderationAdviceRecord 是持久化在会话助手消息中的完整审核建议信封，
// Version=1 表示纯文本分析，Version=2 表示包含附带图片的图文联合分析。
type moderationAdviceRecord struct {
	Version         int                       `json:"version"`
	Target          moderationTargetReference `json:"target"`
	Locale          string                    `json:"locale"`
	TermsDigest     string                    `json:"terms_digest"`
	TermsGeneration int64                     `json:"terms_generation"`
	SkillGeneration int64                     `json:"skill_generation"`
	Advice          moderationOpinion         `json:"advice"`
	ImageSources    []visionImageReference    `json:"image_sources,omitempty"`
}

// moderationRule 表示喂给模型的单条社区条款内容。
type moderationRule struct {
	ID      int64    `json:"id"`
	Version string   `json:"version"`
	Title   string   `json:"title"`
	Blocks  []string `json:"blocks"`
}

// moderationMaterial 汇总一次审核建议推理所需的全部权威输入材料。
type moderationMaterial struct {
	Target    moderationTargetReference
	Content   string
	Authority termsAuthority
	Rules     []moderationRule
	Images    []storedVisionImage
}

// moderationInteger 校验 JSON 数字是否为非负安全整数（上界不超过 JS 安全范围约定值）。
func moderationInteger(value interface{}) (int64, bool) {
	n, ok := value.(float64)
	if !ok || n < 0 || n > 999999999999999 || n != float64(int64(n)) {
		return 0, false
	}
	return int64(n), true
}

// parseModerationAdviceRequest 严格解析审核建议请求体，禁止多余或重复 JSON 成员，
// 并验证目标类型、语言、序号及可选显式 skill_id 的合法性。
func parseModerationAdviceRequest(raw []byte) (moderationAdviceRequest, error) {
	data, ok := ai.DecodeScalarJSON(raw, 8)
	body, object := data.(map[string]interface{})
	rawSkill, hasSkill := body["skill_id"]
	fieldCount := 4
	var skillID *string
	// 可选的显式 skill_id 仅允许指向固定的 moderation-advice，并同步调整预期字段数。
	if hasSkill {
		skill, valid := rawSkill.(string)
		if !valid || skill != "moderation-advice" {
			return moderationAdviceRequest{}, errConversationInvalid
		}
		skillID = &skill
		fieldCount++
	}
	if !ok || !object || len(body) != fieldCount || hasTooManyJSONMembers(raw, fieldCount) {
		return moderationAdviceRequest{}, errConversationInvalid
	}
	kind, _ := body["target_type"].(string)
	locale, _ := body["locale"].(string)
	id, validID := moderationInteger(body["target_id"])
	sequence, validSequence := moderationInteger(body["expected_sequence"])
	if !validID || id == 0 || !validSequence || sequence >= 9999999999 ||
		moderationAdviceContract.Queries[kind] == "" || (locale != "en" && locale != "zh") {
		return moderationAdviceRequest{}, errConversationInvalid
	}
	return moderationAdviceRequest{Kind: kind, ID: id, Locale: locale, Sequence: sequence, SkillID: skillID}, nil
}

// moderationRuleAllowed 限定不同语言允许引用的公开条款 ID 区间（zh: 1-4，en: 5-8）。
func moderationRuleAllowed(locale string, id int64) bool {
	return (locale == "zh" && id >= 1 && id <= 4) || (locale == "en" && id >= 5 && id <= 8)
}

// parseModerationOpinion 严格校验模型生成的结构化审核意见，包括字段完整度、枚举值、
// 理由长度、无风险与建议移除之间的语义互斥以及去重后的条款 ID 归属。
func parseModerationOpinion(raw []byte, locale string) (moderationOpinion, error) {
	value, ok := ai.DecodeScalarJSON(raw, 8)
	body, object := value.(map[string]interface{})
	if !ok || !object || len(body) != 4 || len(raw) > 4096 || hasTooManyJSONMembers(raw, 4) {
		return moderationOpinion{}, errModerationAdviceUnavailable
	}
	result := moderationOpinion{}
	result.Risk, _ = body["risk"].(string)
	result.Reason, _ = body["reason"].(string)
	result.Recommendation, _ = body["recommendation"].(string)
	if !slices.Contains(moderationAdviceContract.options["risk"], result.Risk) ||
		!slices.Contains(moderationAdviceContract.options["recommendation"], result.Recommendation) {
		return moderationOpinion{}, errModerationAdviceUnavailable
	}
	refs, _ := body["rule_ids"].([]interface{})
	// 拒绝无风险却建议删除的矛盾输出，并约束引用条款条数与理由长度。
	if len(refs) < 1 || len(refs) > 4 || strings.TrimFunc(result.Reason, jsTrimSpace) == "" ||
		len(result.Reason) > 1200 || (result.Risk == "none" && result.Recommendation == "consider_removal") {
		return moderationOpinion{}, errModerationAdviceUnavailable
	}
	seen := map[int64]bool{}
	for _, ref := range refs {
		id, valid := moderationInteger(ref)
		if !valid || !moderationRuleAllowed(locale, id) || seen[id] {
			return moderationOpinion{}, errModerationAdviceUnavailable
		}
		seen[id] = true
		result.RuleIDs = append(result.RuleIDs, id)
	}
	return result, nil
}

// moderationDigestHex 校验摘要是否为 64 位小写十六进制 SHA-256 字符串。
func moderationDigestHex(value string) bool {
	_, err := hex.DecodeString(value)
	return err == nil && len(value) == 64 && value == strings.ToLower(value)
}

// validModerationTarget 校验目标引用各字段间的结构不变量：
// 帖子级目标需满足 ID==PostID，且仅 group_* 类型可携带非空 GroupID。
func validModerationTarget(target moderationTargetReference) bool {
	return moderationAdviceContract.Queries[target.Kind] != "" &&
		validKnowledgeID(target.ID) && validKnowledgeID(target.PostID) &&
		(!(target.Kind == "post" || target.Kind == "group_post") || target.ID == target.PostID) &&
		(strings.HasPrefix(target.Kind, "group_") == (target.GroupID != nil)) &&
		(target.GroupID == nil || validKnowledgeID(*target.GroupID))
}

// decodeModerationAdvice 从消息内容反序列化并验证已持久化的审核建议记录；
// 任意元数据、版本号约束或建议语义不合法时返回 nil。
func decodeModerationAdvice(content string) *moderationAdviceRecord {
	var record moderationAdviceRecord
	if json.Unmarshal([]byte(content), &record) != nil || !validModerationTarget(record.Target) ||
		!moderationDigestHex(record.Target.Digest) || !moderationDigestHex(record.TermsDigest) ||
		!validKnowledgeID(record.TermsGeneration) || !validKnowledgeID(record.SkillGeneration) {
		return nil
	}
	// v1 为纯文本模式严禁携带图片引用，v2 仅用于支持图片的帖子类型且图片引用必须有效。
	switch record.Version {
	case 1:
		if len(record.ImageSources) != 0 {
			return nil
		}
	case 2:
		if !moderationHasImages(record.Target.Kind) || !validModerationImageReferences(record.ImageSources) {
			return nil
		}
	default:
		return nil
	}
	raw, err := json.Marshal(record.Advice)
	if err != nil {
		return nil
	}
	if _, err = parseModerationOpinion(raw, record.Locale); err != nil {
		return nil
	}
	return &record
}

// targetDigest 使用长度前缀拼接各字段并计算 SHA-256，防止不同字段划分产生哈希碰撞。
func targetDigest(target moderationTargetReference, content string) string {
	group := ""
	if target.GroupID != nil {
		group = strconv.FormatInt(*target.GroupID, 10)
	}
	hash := sha256.New()
	for _, field := range []string{"moderation-target-v1", target.Kind, strconv.FormatInt(target.ID, 10),
		strconv.FormatInt(target.PostID, 10), group, content} {
		fmt.Fprintf(hash, "%d:%s", len(field), field)
	}
	return hex.EncodeToString(hash.Sum(nil))
}

// readModerationMaterial 在指定事务中按审核员权限读取目标正文、计算内容摘要，
// 并装载当前生效的公开条款权威快照及对应语言规则列表；目标不可见或超限时返回 (nil, nil)。
func readModerationMaterial(ctx context.Context, tx *sql.Tx, actor int64, request moderationAdviceRequest, lockTerms bool) (*moderationMaterial, error) {
	query := moderationAdviceContract.Queries[request.Kind]
	if query == "" {
		return nil, errConversationInvalid
	}
	target := moderationTargetReference{Kind: request.Kind, ID: request.ID}
	var group, length sql.NullInt64
	var content sql.NullString
	err := tx.QueryRowContext(ctx, query, sql.Named("actor_id", actor), sql.Named("target_id", request.ID)).Scan(&target.PostID, &group, &content, &length)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errSessionStore
	}
	if group.Valid {
		target.GroupID = &group.Int64
	}
	if !validModerationTarget(target) {
		return nil, errSessionStore
	}
	textPresent := length.Valid && length.Int64 >= 1 && content.Valid && strings.TrimFunc(content.String, jsTrimSpace) != ""
	// 正文超长或为空（且不满足视觉纯图帖条件）时视作无可审核内容，静默返回 nil。
	if length.Int64 > 1000 || len(content.String) > 4000 || (!textPresent && (!request.Vision || !moderationHasImages(request.Kind))) {
		return nil, nil
	}
	if textPresent && !termsTextValid(content.String) {
		return nil, errSessionStore
	}
	target.Digest = targetDigest(target, content.String)
	raw := contracts.PublicTermsCatalog()
	authority, err := readPublicTermsAuthorityMode(ctx, tx, actor, raw, lockTerms)
	if err != nil {
		return nil, err
	}
	catalog, err := parsePublicTermsCatalog(raw)
	if err != nil {
		return nil, errTermsAuthorityUnavailable
	}
	rules := make([]moderationRule, 0, 4)
	for _, row := range catalog {
		if row.Locale == request.Locale {
			rules = append(rules, moderationRule{row.ID, row.Version, row.Title, row.Blocks})
		}
	}
	return &moderationMaterial{Target: target, Content: content.String, Authority: authority, Rules: rules}, nil
}

// moderationDisplayTarget 是返回给前端的审核目标摘要结构。
type moderationDisplayTarget struct {
	Kind    string `json:"kind"`
	ID      int64  `json:"id"`
	PostID  int64  `json:"post_id"`
	GroupID *int64 `json:"group_id"`
}

// visibleModerationAdvice 表示通过最新一致性校验后对外可见的审核建议视图。
type visibleModerationAdvice struct {
	moderationOpinion
	Target       moderationDisplayTarget `json:"target"`
	Rules        []publicTermsReference  `json:"rules"`
	AnalysisMode string                  `json:"analysis_mode"`
}

// currentModerationAdvice 核验已存审核建议对应的目标内容、公开条款版本及 v2 图片列表是否与数据库当前状态一致，
// 若任意源数据已发生变更则返回 errConversationConflict。
func currentModerationAdvice(ctx context.Context, tx *sql.Tx, actor int64, record *moderationAdviceRecord, lockTerms bool) (*visibleModerationAdvice, error) {
	material, err := readModerationMaterial(ctx, tx, actor, moderationAdviceRequest{
		Kind: record.Target.Kind, ID: record.Target.ID, Locale: record.Locale, Vision: record.Version == 2,
	}, lockTerms)
	if err != nil {
		return nil, err
	}
	if material == nil || material.Target.Digest != record.Target.Digest ||
		material.Authority.Digest != record.TermsDigest || material.Authority.Generation != record.TermsGeneration {
		return nil, errConversationConflict
	}
	result := &visibleModerationAdvice{moderationOpinion: record.Advice,
		Target: moderationDisplayTarget{record.Target.Kind, record.Target.ID, record.Target.PostID, record.Target.GroupID}, AnalysisMode: "text_only"}
	// v2 图文建议还需逐张复核附带图片的存在性、权限与版本哈希。
	if record.Version == 2 {
		if err := recheckModerationVisionImages(ctx, tx, actor, record); err != nil {
			return nil, err
		}
		result.AnalysisMode = "text_and_images"
	}
	for _, rule := range material.Rules {
		for _, id := range record.Advice.RuleIDs {
			if id == rule.ID {
				result.Rules = append(result.Rules, publicTermsReference{Kind: "terms", ID: id, Version: rule.Version})
			}
		}
	}
	return result, nil
}

// moderationAdviceStore 抽象审核建议流程所需的数据库读取、图片复核与消息追加操作。
type moderationAdviceStore interface {
	loadModerationAdvice(context.Context, int64, string, moderationAdviceRequest, moderationPolicy) (*moderationMaterial, int64, error)
	verifyModerationVisionInputs(context.Context, int64, *moderationAdviceRecord) error
	appendAIAssistantMessage(context.Context, int64, string, assistantMessageInput, moderationPolicy) (conversationMessage, error)
}

// loadModerationAdvice 在独立只读事务中校验会话 schema、moderation 用途、消息乐观锁与技能版本，
// 并读取审核目标文本、条款以及可选的视觉图片元数据。
func (s OracleSessions) loadModerationAdvice(ctx context.Context, actor int64, id string, request moderationAdviceRequest, policy moderationPolicy) (*moderationMaterial, int64, error) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return nil, 0, errSessionStore
	}
	defer conn.Close()
	if verifyConversationSchema(ctx, conn) != nil {
		return nil, 0, errConversationSchema
	}
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return nil, 0, errSessionStore
	}
	defer tx.Rollback()
	record, err := readConversationRow(ctx, tx, actor, id, policy, false)
	if err != nil {
		return nil, 0, err
	}
	if record.Purpose != "moderation" {
		return nil, 0, errConversationInvalid
	}
	// 比对当前会话最新消息序号与请求携带的 expected_sequence，防止并发重复生成。
	var sequence int64
	if tx.QueryRowContext(ctx, "SELECT NVL(MAX(sequence_no),0) FROM n_ai_messages WHERE conversation_id=:conversation_id", sql.Named("conversation_id", id)).Scan(&sequence) != nil {
		return nil, 0, errSessionStore
	}
	if sequence != request.Sequence {
		return nil, 0, errConversationConflict
	}
	selected, err := selectConfiguredConversationSkill(ctx, tx, actor, id, request.SkillID, policy)
	if err != nil {
		return nil, 0, err
	}
	material, err := readModerationMaterial(ctx, tx, actor, request, false)
	if err != nil {
		return nil, 0, err
	}
	if material != nil && request.Vision && moderationHasImages(request.Kind) {
		material.Images, err = readModerationVisionImages(ctx, tx, actor, material.Target)
		if err != nil {
			return nil, 0, err
		}
	}
	// 显式回滚只读事务以确保连接干净归还连接池。
	if tx.Rollback() != nil {
		return nil, 0, errSessionStore
	}
	return material, selected.Generation, nil
}

// generateModerationAdvice 编排单次 AI 审核建议的完整生命周期，分阶段记录审计状态，
// 依次完成模型路由、原料装载、图文输入校验、配额扣减、结构化推理、条款核验与结果落库。
func generateModerationAdvice(ctx context.Context, store moderationAdviceStore, actor int64, id string, policy moderationPolicy, config RefreshConfig, request moderationAdviceRequest) (saved *conversationMessage, runErr error) {
	// 提前选择模型以探知是否具备 vision 能力，决定读取原料阶段是否加载帖子图片。
	router, modelErr := config.modelRouter()
	var model ai.Selection
	if modelErr == nil {
		model, modelErr = router.Select("moderation", []string{"structured-output"})
	}
	request.Vision = modelErr == nil && moderationHasImages(request.Kind) && slices.Contains(model.Capabilities, "vision")
	material, generation, err := store.loadModerationAdvice(ctx, actor, id, request, policy)
	if err != nil {
		return nil, err
	}
	audit := newAIRunAudit("moderation_advice", generation)
	if request.SkillID != nil {
		audit.skillSelection = "explicit"
	}
	defer func() { audit.finish(ctx, saved, runErr) }()
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	// 目标不存在、无权查看或无可审核内容时直接返回空结果，不消耗模型配额。
	if material == nil {
		return nil, nil
	}
	audit.stage = "configuration"
	if modelErr != nil {
		return nil, errModerationAdviceUnavailable
	}
	audit.configRevision = model.ConfigurationRevision
	contract := moderationAdviceContract
	var images []ai.VisionImage
	var imageSources []visionImageReference
	system := contract.System
	if request.Vision {
		images, imageSources = moderationVisionInputs(ctx, config.LocalStorage, material.Images)
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if len(images) > 0 {
			system = strings.Replace(contract.System, "这条公开文本", "这条公开帖子提供的文本和附带图片", 1)
		}
	}
	// 若图片均不可用且正文为空，无需发起无效推理。
	if len(images) == 0 && strings.TrimFunc(material.Content, jsTrimSpace) == "" {
		return nil, nil
	}
	prompt, err := json.Marshal(map[string]interface{}{"target_type": request.Kind, "locale": request.Locale, "content": material.Content, "rules": material.Rules})
	// 保守校验总载荷长度，预留 512 token 安全边际避免触发上游上下文溢出。
	budget := min(16384, model.ContextWindowTokens-model.MaxOutputTokens-512)
	if err != nil || int64(len(prompt)+len(system)+len(contract.ResponseSchema)+64) > budget {
		return nil, errModerationAdviceUnavailable
	}
	packet, err := json.Marshal(map[string]interface{}{
		"responseSchema": contract.ResponseSchema, "messages": []map[string]string{
			{"role": "system", "content": system}, {"role": "user", "content": string(prompt)},
		},
	})
	if err != nil {
		return nil, errModerationAdviceUnavailable
	}
	transport, err := ai.NewTransport(config.aiCredential)
	if err != nil {
		return nil, errModerationAdviceUnavailable
	}
	defer transport.CloseIdleConnections()
	review := &moderationAdviceRecord{Version: 1, Target: material.Target, Locale: request.Locale, TermsDigest: material.Authority.Digest,
		TermsGeneration: material.Authority.Generation, SkillGeneration: generation, ImageSources: imageSources}
	// v2 图文模式在扣配额和推理前复核图片证据仍在库中且未篡改，避免为过期快照付费。
	if len(imageSources) > 0 {
		review.Version = 2
		audit.stage = "evidence"
		if err := store.verifyModerationVisionInputs(ctx, actor, review); err != nil {
			return nil, err
		}
	}
	audit.stage = "quota"
	if err := requireAIModelQuota(ctx, config.AIModelQuotaLimiter, actor, 1); err != nil {
		return nil, err
	}
	audit.stage = "inference"
	// 带图推理屏蔽流式增量回调，确保最终结构化 JSON 一次性完整解析。
	inferenceCtx := ctx
	if len(images) > 0 {
		inferenceCtx = ai.WithStreamDeltas(ctx, nil)
	}
	result, err := transport.InferWithImages(inferenceCtx, model, packet, images)
	if err != nil || result.FinishReason != "stop" || len(result.ToolCalls) != 0 || ctx.Err() != nil {
		return nil, errModerationAdviceUnavailable
	}
	advice, err := parseModerationOpinion([]byte(result.Text), request.Locale)
	if err != nil {
		return nil, err
	}
	// 二次确认模型引用的所有条款 ID 确实属于本次提供的规则集合，防止条款幻觉。
	for _, id := range advice.RuleIDs {
		if !slices.ContainsFunc(material.Rules, func(rule moderationRule) bool { return rule.ID == id }) {
			return nil, errModerationAdviceUnavailable
		}
	}
	review.Advice = advice
	audit.stage = "persist"
	message, err := store.appendAIAssistantMessage(ctx, actor, id, assistantMessageInput{
		ModerationAdvice: review, ExpectedSequence: request.Sequence, ModelID: model.ProfileID, ModelVersion: model.ModelVersion,
		ConfigRevision: model.ConfigurationRevision, SkillGeneration: generation,
	}, policy)
	if err != nil {
		return nil, err
	}
	return &message, nil
}
