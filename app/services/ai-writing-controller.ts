/**
 * AI 写作助手与站内知识问答（`writing` / `knowledge`）共享控制器与协议校验模块。
 *
 * 职责与核心流程：
 * - 定义消息长度限制、知识引用安全跳转解析（`citationTarget`）及用户/助手回执序列校验；
 * - 通过 `createWritingController` 驱动完整会话状态机：可用性/技能探测、会话创建、消息追加、
 *   流式回复生成与中止、序列冲突与 404 会话缺失恢复、向前/向后历史消息分页（含旧后端 `forwardOnly` 兼容）；
 * - 借助两级 `AbortController`（会话生命周期 `session` + 单次生成 `generation`）保证关闭或取消后不产生脏状态回写。
 */
import { aiQuotaRetry } from './ai-quota-notice';
import { validateAiConversationPage } from '../utils/ai-conversation-page';

/** 单条 AI 用户消息允许的最大 UTF-8 字节长度（64 KiB）。 */
export const aiMessageMaxBytes = 65_536;

/** 将去首尾空白后的用户草稿与可选写作指令按空行拼接为最终提交内容。 */
export function aiMessageContent(draft: string, instruction?: string): string {
  const content = draft.trim();
  return content && instruction ? `${instruction}\n\n${content}` : content;
}

/** 计算字符串经 UTF-8 编码后的实际字节数，用于与后端字节上限对齐校验。 */
export function aiMessageBytes(content: string): number {
  return new TextEncoder().encode(content).length;
}

/** AI 历史会话列表项元数据。 */
export interface WritingConversation { conversation_id: string; purpose: string; title: string | null; updated_at: string }
/** 知识问答回复中附带的引用来源条目（涵盖公开帖/评论、服务条款、群帖/群评及群知识库文档）。 */
export type KnowledgeCitation =
  | { kind: 'post' | 'comment' | 'terms' | 'group_post' | 'group_comment'; id: number; version: string; post_id?: number; group_id?: number }
  | { kind: 'group_knowledge_doc'; doc_id: number; group_id: number; revision: number; version: string };
/** 经安全校验后可直接用于前端路由跳转的引用目标描述。 */
type CitationTarget =
  | {kind:'post';id:number}
  | {kind:'terms';href:string}
  | {kind:'group';groupId:number;postId:number;commentId?:number};
/** 校验引用 ID 为 1 ~ 999,999,999,999,999 范围内的安全正整数，防止越界或注入。 */
const validCitationId = (id: unknown): id is number =>
  typeof id === 'number' && Number.isSafeInteger(id) && id >= 1 && id <= 999_999_999_999_999;

/**
 * 校验知识引用来源并解析为站内可跳转目标。
 * 强制验证 64 位小写十六进制版本哈希、ID 合法性及跨字段一致性；
 * `group_knowledge_doc` 不直接映射站内帖子路由，非法或不匹配记录统一返回 `null`。
 */
export function citationTarget(source:KnowledgeCitation):CitationTarget|null {
  // 排除群知识库文档及 ID、64 位十六进制 SHA-256 版本签名不合法的引用
  if(!source || source.kind === 'group_knowledge_doc' || !Number.isSafeInteger(source.id) || source.id<1 || source.id>999999999999999 || typeof source.version!=='string' || source.version.length!==64 || !/^[0-9a-f]{64}$/.test(source.version)) return null;
  // 群组帖子与群组评论：必须提供合法的 group_id 与 post_id，且 group_post 的 post_id 必须等于自身 id
  if (source.kind === 'group_post' || source.kind === 'group_comment') {
    if (typeof source.group_id !== 'number' || !Number.isSafeInteger(source.group_id) || source.group_id < 1 || !validCitationId(source.post_id) ||
        (source.kind === 'group_post' && source.post_id !== source.id)) return null;
    return source.kind === 'group_comment'
      ? {kind:'group',groupId:source.group_id,postId:source.post_id,commentId:source.id}
      : {kind:'group',groupId:source.group_id,postId:source.post_id};
  }
  // 非群组类型引用禁止携带 group_id，防止字段混淆
  if ('group_id' in source) return null;
  // 服务条款引用：id 1..4 对应中文 4 个章节，5..8 对应英文 4 个章节
  if(source.kind==='terms') {
    if(source.post_id!==undefined || source.id>8) return null;
    const locale=source.id<=4?'zh':'en',section=['acceptance','accounts','conduct','termination'][(source.id-1)%4];
    return {kind:'terms',href:`/${locale}/auth/terms?citation=${source.id}.${source.version}#${section}`};
  }
  if(source.kind!=='post' && source.kind!=='comment') return null;
  // 公开帖与评论统一跳转到所属帖子详情，且 post 类型要求 post_id 与 id 一致
  const id=source.post_id ?? (source.kind==='post'?source.id:null);
  if(typeof id!=='number' || !Number.isSafeInteger(id) || id<1 || id>999999999999999 || (source.kind==='post' && id!==source.id)) return null;
  return {kind:'post',id};
}
/** 会话中的单条消息记录（含顺序号、可选引用与模型配置版本信息）。 */
export interface WritingMessage { message_id: string; sequence_no: number; role: string; content: string; citations?: KnowledgeCitation[]; model_version?: string | null; config_revision?: number | null }
/** 校验追加或生成接口返回的消息回执归属于目标会话、角色匹配且顺序号在合法区间内。 */
function validateMessageReceipt(receipt: unknown, id: string, role: 'user' | 'assistant'): number {
  const value = receipt as Partial<WritingMessage & {conversation_id: string}> | null;
  if (!value || value.conversation_id !== id || value.role !== role ||
      typeof value.message_id !== 'string' || !value.message_id ||
      typeof value.sequence_no !== 'number' || !Number.isSafeInteger(value.sequence_no) ||
      value.sequence_no < 1 || value.sequence_no > 9_999_999_999) throw Error(`invalid ${role} receipt`);
  return value.sequence_no;
}
/** 校验用户消息追加回执并返回服务端分配的 `sequence_no`。 */
export function validateUserReceipt(receipt: unknown, id: string): number {
  return validateMessageReceipt(receipt, id, 'user');
}
/** 校验助手回复回执，若传入期望用户序号则额外断言助手序号严格等于 `expectedUserSequence + 1`。 */
export function validateAssistantReceipt(receipt: unknown, id: string, expectedUserSequence?: number): void {
  const sequence = validateMessageReceipt(receipt, id, 'assistant');
  if (expectedUserSequence !== undefined && sequence !== expectedUserSequence + 1) throw Error('invalid assistant sequence');
}
/** 历史会话游标分页响应结构。 */
export interface WritingPage { items: WritingConversation[]; next_cursor: string | null }
/** AI 能力开关矩阵（按业务用途区分启用状态）。 */
interface AiRoleFlags { knowledge: boolean; writing: boolean; group?: boolean; moderation?: boolean }
/** AI 技能所属用途键名。 */
export type AiSkillPurpose = keyof AiRoleFlags;
/** 后端下发的单个 AI 技能摘要信息。 */
export interface AiSkillSummary { id: string; purpose: AiSkillPurpose; version: number; enabled: boolean; explicitSelection?: boolean }
/** AI 可用性探测响应（含总开关、底层推理配置状态、技能清单与模型配置版本）。 */
export interface AiAvailability extends AiRoleFlags { inference?: AiRoleFlags; skills?: AiSkillSummary[]; modelConfigRevision?: number }
/** 控制器对外暴露的可用性五态：`unconfigured` 表示功能已开但未配置推理服务。 */
export type AiAvailabilityState = 'loading' | 'enabled' | 'disabled' | 'unconfigured' | 'unknown';
/** 注入控制器的 AI 后端适配器接口，解耦网络层与状态机逻辑。 */
export interface WritingApi {
  availability(signal?: AbortSignal): Promise<AiAvailability>;
  create(signal?: AbortSignal, title?: string): Promise<{ conversation_id: string }>;
  read(id: string, signal?: AbortSignal): Promise<WritingConversation>;
  append(id: string, content: string, signal?: AbortSignal): Promise<number>;
  generate(id: string, searchPhrase?: string, signal?: AbortSignal, selectSkill?: boolean, expectedSequence?: number, onDelta?: (text: string) => void): Promise<unknown>;
  messages(id: string, after: number, signal?: AbortSignal, before?: number): Promise<WritingMessage[]>;
  list(after: string | null, signal?: AbortSignal): Promise<WritingPage>;
  remove(id: string, signal?: AbortSignal): Promise<unknown>;
}
/** 控制器可能进入的细分错误码，用于 UI 精准引导刷新、重试或倒计时提示。 */
export type WritingError = 'generation' | 'generation-stopped' | 'reply-saved' | 'append-unknown' | 'history' | 'delete-unknown' | 'conversation-missing' | 'sequence-conflict' | 'title-too-long' | 'too-long' | 'search-invalid' | 'quota';
/** AI 写作/知识会话面板的响应式状态容器接口。 */
export interface WritingState {
  availability: AiAvailabilityState;
  skill?: AiSkillSummary;
  modelConfigRevision?: number;
  explicitSkill: boolean;
  id: string | null; draft: string; titleDraft: string; searchPhrase: string; messages: WritingMessage[]; history: WritingConversation[];
  hasOlderMessages: boolean;
  historyCursor: string | null; historyLoaded: boolean; historyBusy: boolean;
  busy: boolean; refreshRequired: boolean; savedReplyPending: boolean; error: WritingError | null; insufficientEvidence: boolean;
  generating: boolean;
  preview: string;
  quotaRetry: number;
}
/** 生成初始空白的 `WritingState` 对象，供组件挂载或 `close()` 复位使用。 */
export function initialWritingState(): WritingState {
  return {availability:'loading',skill:undefined,modelConfigRevision:undefined,explicitSkill:false,id:null,draft:'',titleDraft:'',searchPhrase:'',messages:[],hasOlderMessages:false,history:[],historyCursor:null,historyLoaded:false,historyBusy:false,busy:false,generating:false,preview:'',refreshRequired:false,savedReplyPending:false,error:null,insufficientEvidence:false,quotaRetry:0};
}
/**
 * 创建 AI 写作或知识问答会话控制器实例。
 *
 * @param api 底层 API 适配器实现。
 * @param state 外部持有的可变响应式状态对象，控制器原地变更其字段。
 * @param purpose 当前控制器用途（`'writing'` 或 `'knowledge'`），决定可用性键名、检索词校验与证据不足判定。
 * @param onConversationMissing 远端返回 404 时通知外层（例如同步路由或清理选中态）的可选回调。
 */
export function createWritingController(
  api: WritingApi, state: WritingState, purpose: 'writing' | 'knowledge' = 'writing',
  onConversationMissing?: (id: string) => void
) {
  // 可用性请求自增序号，用于丢弃乱序返回的旧探测结果
  let availabilityRequest = 0;
  // 历史会话列表修订号，删除/404 清理时递增以拦截过期的分页回写
  let historyRevision = 0;
  // 标记服务端是否不支持 before_sequence 逆向分页（旧版后端仅支持正向翻页）
  let forwardOnly = false;
  // 会话级中止控制器：close() 时中止所有挂起请求并阻断后续状态写入
  const session = new AbortController();
  const { signal } = session;
  // 单次流式生成的中止控制器，用于用户手动点击“停止生成”
  let generation: AbortController | undefined;
  /** 包装异步请求：在发起前与完成后双向检查会话中止信号，杜绝关闭后的幽灵更新。 */
  async function request<T>(action: () => Promise<T>) {
    signal.throwIfAborted();
    const result = await action();
    signal.throwIfAborted();
    return result;
  }
  /** 销毁控制器：中止全部会话请求与正在进行的生成流，并将状态重置为初始值。 */
  function close() {
    session.abort();
    generation?.abort();
    Object.assign(state, initialWritingState());
  }
  /** 仅中止当前正在进行的模型流式生成，保留会话本身供用户刷新对账。 */
  function stopGeneration() {
    generation?.abort();
  }
  /** 探测当前用途的 AI 功能可用性、推理后端配置状态及关联技能摘要。 */
  async function loadAvailability() {
    if (signal.aborted) return;
    const revision = ++availabilityRequest;
    state.availability = 'loading';
    state.skill = undefined;
    state.modelConfigRevision = undefined;
    state.explicitSkill = false;
    try {
      const flags = await request(() => api.availability(signal));
      if (!signal.aborted && revision === availabilityRequest) {
        state.skill = flags.skills?.find(skill => skill.purpose === purpose);
        state.modelConfigRevision = flags.modelConfigRevision;
        // 区分“功能关闭”与“功能开启但推理服务未配置”两种不可用态
        if (!flags[purpose]) state.availability = 'disabled';
        else state.availability = flags.inference?.[purpose] === false ? 'unconfigured' : 'enabled';
      }
    } catch {
      if (!signal.aborted && revision === availabilityRequest) state.availability = 'unknown';
    }
  }
  /** 仅知识问答模式校验检索短语：要求合法 Unicode 代理对、非空、无控制字符且 UTF-8 不超 256 字节。 */
  function validatedPhrase(): string | undefined {
    if (purpose !== 'knowledge') return undefined;
    const raw=state.searchPhrase, phrase=raw.trim();
    if (!raw.isWellFormed() || !phrase || /[\u0000-\u001f\u007f]/.test(phrase) || new TextEncoder().encode(phrase).length>256) { state.error='search-invalid'; return undefined; }
    return phrase;
  }
  /**
   * 触发单轮 AI 回复生成，实时累加流式预览并按错误类型归类处理。
   * 成功落库后标记 `savedReplyPending = true`（知识问答证据不足除外），待调用方调用 `refresh()` 同步落库消息。
   */
  async function generateReply(id: string, expectedSequence: number, phrase?: string) {
    const current = new AbortController();
    generation = current;
    state.generating = true;
    try {
      // 仅当用户主动勾选且技能允许显式选择并处于启用态时，才向后端透传 selectSkill
      const selectSkill = state.explicitSkill &&
        state.skill?.explicitSelection === true && state.skill.enabled;
      const result = await request(() => api.generate(id, phrase, current.signal, selectSkill, expectedSequence, text => {
        if (!signal.aborted && !current.signal.aborted) state.preview += text;
      }));
      current.signal.throwIfAborted();
      // 知识问答模式需校验生成结果状态，区分正常生成与“证据不足”降级响应
      if (purpose === 'knowledge') {
        if (!result || typeof result !== 'object' || !('status' in result) || !['generated', 'insufficient_evidence'].includes(String(result.status))) throw Error('invalid generation result');
        state.insufficientEvidence = result.status === 'insufficient_evidence';
      }
      state.savedReplyPending = !state.insufficientEvidence;
    } catch (error) {
      signal.throwIfAborted();
      // 用户主动停止生成：服务端可能已落库部分或完整结果，要求用户刷新对账
      if (current.signal.aborted) {
        state.refreshRequired = true;
        state.error = 'generation-stopped';
        return;
      }
      // HTTP 409：会话在并发标签页被推进，当前期望序号已过期
      const failure = error as {statusCode?: number; status?: number} | null;
      if ((failure?.statusCode ?? failure?.status) === 409) {
        state.refreshRequired = true;
        state.error = 'sequence-conflict';
        return;
      }
      // HTTP 429：进入配额限流态并记录 Retry-After 秒数；其余异常继续抛出交由外层统一收口
      const retry = aiQuotaRetry(error);
      if (retry === null) {
        state.refreshRequired = true;
        throw error;
      }
      state.error = 'quota';
      state.quotaRetry = retry;
    } finally {
      generation = undefined;
      if (!signal.aborted) {
        state.generating = false;
        state.preview = '';
      }
    }
  }
  /** 拉取单页消息并严格校验单页条数（<=50）、序号严格递增且落在 `(after, before)` 区间、角色合法。 */
  async function readMessagePage(id: string, after: number, before?: number): Promise<WritingMessage[]> {
    const page = await request(() => api.messages(id, after, signal, before));
    if (!Array.isArray(page) || page.length > 50) throw Error('invalid history');
    for (const message of page) {
      if (!Number.isSafeInteger(message.sequence_no) || message.sequence_no <= after ||
          (before !== undefined && message.sequence_no >= before) ||
          typeof message.content !== 'string' || !['user', 'assistant'].includes(message.role)) throw Error('invalid message');
      after = message.sequence_no;
    }
    return page;
  }
  /** 兼容旧版仅支持正向翻页的后端：循环正向拉取并维护 `before` 之前最多 50 条的滑动窗口。 */
  async function readForwardWindow(id: string, result: WritingMessage[] = [], before = 10_000_000_000) {
    let after = result.at(-1)?.sequence_no ?? 0;
    for (;;) {
      const page = await readMessagePage(id, after);
      result = [...result, ...page.filter(message => message.sequence_no < before)].slice(-50);
      const last = page.at(-1)?.sequence_no ?? after;
      if (page.length < 50 || last >= before) return result;
      after = last;
    }
  }
  /** 读取会话最近一页消息，并自动探测后端是否忽略 `before_sequence` 而退化为 `forwardOnly` 模式。 */
  async function readRecent(id: string): Promise<{messages: WritingMessage[]; forwardOnly: boolean}> {
    const recent = await readMessagePage(id, 0, 10_000_000_000);
    // Older servers ignore before_sequence and may return their first full page.
    // 旧版服务端会忽略 before_sequence 参数并从第 1 条开始返回整页，此时回退到正向滑动窗口扫至尾部
    const legacy = recent.length === 50 && recent[0]?.sequence_no === 1;
    return {messages: legacy ? await readForwardWindow(id, recent) : recent, forwardOnly: legacy};
  }
  /** 读取早于 `before` 序号的一页更早消息；在 `forwardOnly` 兼容模式下优先尝试邻近区间再兜底全扫。 */
  async function readOlder(id: string, before: number) {
    if (!forwardOnly) return readMessagePage(id, 0, before);
    const after = Math.max(0, before - 51);
    const nearby = (await readMessagePage(id, after)).filter(message => message.sequence_no < before);
    // Gaps in older histories can leave part or all of the page outside this range.
    // 历史序号存在空洞时邻近 50 个编号可能不足一整页，必要时从头正向扫描补齐窗口
    return after === 0 || nearby.length === 50 ? nearby : readForwardWindow(id, [], before);
  }
  /** 更新当前渲染消息列表，并依据首条消息序号与页满标志推导是否还有更早历史可加载。 */
  function displayMessages(messages: WritingMessage[], fullPage = messages.length === 50) {
    state.messages = messages;
    state.hasOlderMessages = fullPage && (messages[0]?.sequence_no ?? 0) > 1;
  }
  /** 向上加载更早一页历史消息并前置拼接到当前消息流中。 */
  async function loadOlderMessages() {
    const id = state.id;
    const before = state.messages[0]?.sequence_no;
    if (!id || !before || !state.hasOlderMessages || state.busy || state.savedReplyPending || signal.aborted) return;
    state.busy = true;
    state.error = null;
    try {
      const page = await readOlder(id, before);
      displayMessages([...page, ...state.messages], page.length === 50);
    } catch (error) {
      if (!forgetMissing(id, error) && !signal.aborted) state.error = 'history';
    } finally {
      if (!signal.aborted) state.busy = false;
    }
  }
  /** 重新拉取当前会话最新窗口消息并清除待刷新/待同步回复标记。 */
  async function refresh() {
    if (!state.id) return;
    const recent = await readRecent(state.id);
    signal.throwIfAborted();
    forwardOnly = recent.forwardOnly;
    displayMessages(recent.messages); state.refreshRequired=false;
    state.savedReplyPending = false;
  }
  /** 校验当前消息列表尾部确实是指定序号的用户消息，用于检测多端并发写入导致的序列冲突。 */
  function matchesLatestUser(sequence: number): boolean {
    const latest = state.messages.at(-1);
    return latest?.role === 'user' && latest.sequence_no === sequence;
  }
  /**
   * 统一处理 HTTP 404 会话不存在异常：
   * 推进历史修订号并从本地列表移除该会话；若正处于打开状态则清空视图并在需要时恢复用户刚提交的草稿。
   */
  function forgetMissing(id: string | null, error: unknown, submitted?: string): boolean {
    const failure = error as {statusCode?: number; status?: number} | null;
    if (signal.aborted || !id || (failure?.statusCode ?? failure?.status) !== 404) return false;
    historyRevision++;
    state.history = state.history.filter(item => item.conversation_id !== id);
    if (state.id === id) {
      state.id = null;
      displayMessages([]);
      state.refreshRequired = false;
      state.savedReplyPending = false;
      state.insufficientEvidence = false;
      // 保留用户刚发送的草稿，避免会话被他端删除导致输入丢失
      if (!state.draft && submitted) state.draft = submitted;
    }
    state.error = 'conversation-missing';
    onConversationMissing?.(id);
    return true;
  }
  /**
   * 完整发送一轮对话：
   * 1. 校验标题长度、UTF-8 字节上限及知识检索词；
   * 2. 若无当前会话则自动新建并回调 `onConversationCreated`；
   * 3. 追加用户消息并立即回读刷新校验尾部序号，防止并发错位；
   * 4. 触发流式回复并在回复落库后再次 `refresh()` 拉取最终持久化消息（含引用与版本字段）。
   */
  async function send(instruction?: string, onConversationCreated?: (id: string) => void) {
    const draft=state.draft.trim();
    if (signal.aborted || state.busy || state.refreshRequired || state.availability !== 'enabled' || !draft) return;
    const title = state.id === null ? state.titleDraft.trim() : '';
    if (title.length > 200) {state.error='title-too-long';return}
    // 写作模式允许拼接预设写作指令，知识问答模式仅发送原始问题文本
    const content = aiMessageContent(draft, purpose === 'writing' ? instruction : undefined);
    if (aiMessageBytes(content) > aiMessageMaxBytes) {state.error='too-long';return}
    const phrase=validatedPhrase();if (purpose==='knowledge' && phrase===undefined) return;
    state.busy=true;state.error=null;state.insufficientEvidence=false;
    try {
      const existing = state.id;
      const id=existing ?? (await request(() => api.create(signal, title || undefined))).conversation_id;
      signal.throwIfAborted();
      if (!id) throw Error('invalid conversation');
      state.id=id;
      state.titleDraft='';
      if (existing === null) onConversationCreated?.(id);
      let sequence: number;
      try {
        sequence = await request(() => api.append(id,content,signal));
      } catch (error) {
        // 追加失败时无法确定服务端是否已落库，标记 refreshRequired 强制对账后再操作
        if (!forgetMissing(id, error) && !signal.aborted) {
          state.refreshRequired = true;
          state.error = 'append-unknown';
        }
        return;
      }
      signal.throwIfAborted();
      state.draft='';
      await refresh();
      // 若刷新后尾部已非刚才追加的用户消息，说明存在并发写入，中止生成避免错答
      if (!matchesLatestUser(sequence)) {
        state.error = 'sequence-conflict';
        return;
      }
      await generateReply(id,sequence,phrase);
      // 流式回复确认落库后再拉一次全量消息以同步最终 citations 与规范内容
      if (state.savedReplyPending) await refresh();
    } catch (error) {
      if (!forgetMissing(state.id, error, draft) && !signal.aborted) {
        state.refreshRequired = state.id !== null;
        // 区分“回复已落库但回读刷新失败”与“生成阶段本身失败”
        state.error = state.savedReplyPending ? 'reply-saved' : 'generation';
      }
    }
    finally {if (!signal.aborted) state.busy=false}
  }
  /**
   * 对当前会话执行刷新对账或重新生成回复。
   *
   * @param generate 为 true 时先刷新确认尾部仍为原待回复用户消息后再触发生成；为 false 时仅执行纯刷新对账。
   */
  async function retry(generate=true) {
    if (signal.aborted || state.busy || !state.id ||
        (generate && (state.availability !== 'enabled' || state.savedReplyPending))) return;
    const id = state.id;
    const last = state.messages.at(-1);
    const expected = last?.role === 'user' ? last.sequence_no : undefined;
    const phrase=generate ? validatedPhrase() : undefined;
    if (generate && purpose==='knowledge' && phrase===undefined) return;
    state.busy=true;state.error=null;state.insufficientEvidence=false;
    if (!generate && purpose === 'knowledge') displayMessages([]);
    try {
      await refresh();
      if (generate && expected !== undefined) {
        if (!matchesLatestUser(expected)) {
          state.error = 'sequence-conflict';
          return;
        }
        await generateReply(id,expected,phrase);
        if (state.savedReplyPending) await refresh();
      }
    }
    catch (error) {
      if (!forgetMissing(id, error) && !signal.aborted) {
        state.refreshRequired = true;
        state.error = state.savedReplyPending ? 'reply-saved' : !generate && purpose === 'knowledge' ? 'history' : 'generation';
      }
    }
    finally {if (!signal.aborted) state.busy=false}
  }
  /** 基于游标加载历史会话列表（`reset=true` 从首页重新拉取，`false` 追加下一页），按 `purpose` 过滤。 */
  async function loadHistory(reset=true) {
    if (signal.aborted || state.historyBusy) return;
    state.historyBusy=true;state.error=null;
    const revision = historyRevision;
    try {
      const cursor=reset?null:state.historyCursor;
      const page=await request(() => api.list(cursor,signal));
      signal.throwIfAborted();
      // 若拉取期间发生了删除或 404 清理，丢弃本次过期的分页快照
      if (revision !== historyRevision) return;
      if (!Array.isArray(page.items) || page.items.length > 50) throw Error('invalid history page');
      // 校验分页游标无重复/回环，防止异常响应导致无限翻页
      const next = validateAiConversationPage(page.items.map(item => item?.conversation_id), cursor, page.next_cursor);
      const items=page.items.filter(item=>item.purpose===purpose);
      state.history=reset?items:[...state.history,...items];state.historyCursor=next;state.historyLoaded=true;
    } catch {if (!signal.aborted && revision === historyRevision) state.error='history'}
    finally {if (!signal.aborted) state.historyBusy=false}
  }
  /**
   * 选中并打开指定历史会话：先校验元数据的 `conversation_id` 与 `purpose`，再拉取最近消息页。
   * 通过 `current()` 回调兼容外层路由/选中态快速切换时的竞态丢弃。
   */
  async function select(id:string, current: () => boolean = () => true) {
    if(signal.aborted || state.busy)return;
    const alreadyOpen = state.id === id;
    state.busy=true;state.error=null;
    if (alreadyOpen && purpose === 'knowledge') displayMessages([]);
    try {
      const record = await request(() => api.read(id, signal));
      if (!current()) return;
      // 防止将其他用途（如 writing/knowledge 混用）的会话错误加载到当前面板
      if (record.conversation_id !== id || record.purpose !== purpose) {
        if (alreadyOpen) state.refreshRequired = true;
        state.error = 'conversation-missing';
        return;
      }
      const recent=await readRecent(id);signal.throwIfAborted();
      if (!current()) return;
      forwardOnly = recent.forwardOnly;
      // 仅切换至新会话时清空草稿与检索词；原地重载当前会话时保留用户输入
      if (!alreadyOpen) {
        state.draft = '';
        state.titleDraft = '';
        state.searchPhrase = '';
      }
      state.id=id;displayMessages(recent.messages);state.refreshRequired=false;state.savedReplyPending=false;state.insufficientEvidence=false;
    }
    catch (error) {
      if (current() && !forgetMissing(id, error) && !signal.aborted) {
        if (alreadyOpen) state.refreshRequired = true;
        state.error = 'history';
      }
    }
    finally {if (!signal.aborted) state.busy=false}
  }
  /** 删除当前打开的会话并重置本地消息与草稿，将历史列表标为未加载以便下次刷新。 */
  async function remove() {
    if(signal.aborted || state.busy||!state.id)return;
    const id = state.id;
    state.busy=true;state.error=null;
    try {await request(() => api.remove(id,signal));signal.throwIfAborted();state.id=null;displayMessages([]);state.draft='';state.searchPhrase='';state.refreshRequired=false;state.savedReplyPending=false;state.historyLoaded=false;state.insufficientEvidence=false}
    catch (error) {
      if (!forgetMissing(id, error) && !signal.aborted) {
        state.error = 'delete-unknown';
        state.refreshRequired = true;
      }
    }
    finally {if (!signal.aborted) state.busy=false}
  }
  /** 在空闲状态下清空当前选中会话与输入草稿，切换到新建空白会话视图。 */
  function reset() {if(!state.busy){state.id=null;displayMessages([]);state.draft='';state.titleDraft='';state.searchPhrase='';state.error=null;state.refreshRequired=false;state.savedReplyPending=false;state.insufficientEvidence=false}}
  return {send,retry,loadHistory,loadOlderMessages,loadAvailability,select,remove,reset,stopGeneration,close};
}
