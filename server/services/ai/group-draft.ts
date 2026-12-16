// 群运营草稿生成编排服务。
// 负责解析群运营请求、按短连接拉取受权群组证据、驱动 agent 模型的两阶段工具调用
// （首轮工具提案 + 可选社区情绪对比分析 + 二轮预算自适应草稿生成），并将结果带证据摘要写入会话。

import { generationDeltas } from './stream-response';
import type { H3Event } from 'h3';
import type { Connection } from 'oracledb';
import { v2Auth, v2BadRequest, v2Conflict, v2Connection, v2One } from '~/server/utils/v2';
import { AiQuotaError, requireAiModelQuota } from '~/server/utils/ai-model-quota';
import { AiRunAudit } from './run-audit';
import { appendGroupDraft, readConversation } from './conversation-store';
import { groupDraftExamplesTool, groupDraftSystem, groupDraftTools, groupEvidenceDigest, groupLookback, groupSentimentDigest,
  isGroupDraftKind, validGroupDraftTools, validGroupSearchTerm, type GroupDraftKind } from './group-draft-record';
import { readGroupEvidence, readGroupSentimentEvidence, type GroupEvidence } from './group-evidence';
import { classifySentimentTexts, communitySentimentTool, sentimentEnabled, type SentimentSignal } from './sentiment-flow';
import { AiInferenceTransport, type AiInferenceResult } from './inference-transport';
import type { AiModelRouter } from './model-configuration';
import { configuredModelRouter } from './model-source';
import { hasTooManyAiBodyMembers } from './knowledge-search-body';
import { selectConfiguredConversationSkill } from './skill-conversation';

/** 群运营草稿生成因模型配置、推理或预算失败不可用时抛出的领域错误。 */
export class GroupDraftUnavailable extends Error {}

/** 群运营草稿接口解析后的请求载荷。 */
export interface GroupDraftRequest {
  kind: GroupDraftKind;
  expected_sequence: number;
  skill_id?: 'group-brief';
  search_term?: string;
}

/**
 * 解析并严格校验群运营草稿请求体字节流。
 * 拒绝未知字段、重复键以及非法 `kind`、`expected_sequence`、`skill_id` 或 `search_term`。
 */
export function parseGroupDraftRequest(bytes: Uint8Array): GroupDraftRequest {
  let body: Partial<GroupDraftRequest> | null;
  let text: string;
  try {
    text = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(bytes);
    body = JSON.parse(text);
  }
  catch { v2BadRequest('群运营草稿参数错误'); }
  if (!body || typeof body !== 'object' ||
      Object.keys(body).length !== 2 + Number(Object.hasOwn(body, 'skill_id')) + Number(Object.hasOwn(body, 'search_term')) ||
      hasTooManyAiBodyMembers(text, Object.keys(body).length) ||
      (Object.hasOwn(body, 'skill_id') && body.skill_id !== 'group-brief') ||
      (Object.hasOwn(body, 'search_term') && !validGroupSearchTerm(body.search_term)) ||
      !isGroupDraftKind(body.kind) || typeof body.expected_sequence !== 'number' ||
      !Number.isSafeInteger(body.expected_sequence) || body.expected_sequence < 0 || body.expected_sequence >= 9999999999) {
    v2BadRequest('群运营草稿参数错误');
  }
  return { kind: body.kind, expected_sequence: body.expected_sequence,
    ...(body.skill_id ? { skill_id: body.skill_id } : {}),
    ...(body.search_term ? { search_term: body.search_term } : {}) };
}

/** 借用单次数据库连接执行短操作并在退出时确保归还，避免推理阶段长时间占用连接池。 */
async function withConnection<T>(event: H3Event, action: (connection: Connection) => Promise<T>): Promise<T> {
  const connection = await v2Connection(event);
  try { return await action(connection); }
  finally { await connection.close(); }
}

/** 将对象序列化为 JSON 并转义 U+2028/U+2029，避免特殊分隔符破坏模型消息或流解析。 */
function encodeGroupDraftInput(value: object): string {
  return JSON.stringify(value).replaceAll('\u2028','\\u2028').replaceAll('\u2029','\\u2029');
}

/**
 * 群运营草稿生成主入口：先预检会话归属、群权限、消息序号和技能可用工具，
 * 再执行两阶段推理并全程纳入 `AiRunAudit` 审计生命周期。
 */
export async function generateGroupDraft(event: H3Event, id: string, request: GroupDraftRequest, signal: AbortSignal) {
  const actor = v2Auth(event);
  signal.throwIfAborted();
  // 可复用的数据库预检与证据加载器（首检与模型提出 search_term 后的二检共用）。
  const load = (searchTerm?: string) => withConnection(event, async connection => {
    const conversation = await readConversation(event, connection, id);
    if (conversation.purpose !== 'group' || conversation.group_id === null) v2BadRequest('群运营草稿参数错误');
    const evidence = await readGroupEvidence(event, connection, conversation.group_id, {
      lookbackDays: groupLookback(request.kind), ...(searchTerm === undefined ? {} : {searchTerm, matchExcerpt:true}),
    });
    const sequence = await v2One(connection, 'SELECT NVL(MAX(sequence_no),0) AS last_sequence FROM n_ai_messages WHERE conversation_id=:conversation_id', {conversation_id:id});
    if (sequence?.LAST_SEQUENCE !== request.expected_sequence) v2Conflict('会话已变更，请重试');
    const selected = await selectConfiguredConversationSkill(event, connection, {
      ownerUserId: actor.userId, purpose: 'group', groupId: conversation.group_id,
    }, request.skill_id ?? null);
    // 确保当前启用的技能已授予所有契约必需工具，否则拒绝继续推理。
    if (groupDraftTools.some(tool => !selected.skill.tools.some(name => name === tool.name))) {
      throw new Error('SKILL_UNAVAILABLE');
    }
    return {evidence, groupId:conversation.group_id, configGeneration: selected.configGeneration};
  });
  const initial = await load(request.search_term);
  const audit = new AiRunAudit(event, 'group_draft', initial.configGeneration,
    request.skill_id ? 'explicit' : 'purpose-default');
  try {
    const result = await generateApprovedGroupDraft(event, id, request, signal, actor.userId, initial, load, audit);
    audit.finish(result.status);
    return result;
  } catch (error) {
    audit.fail(error, signal);
    throw error;
  }
}

type DraftEvidence = {evidence: GroupEvidence; groupId:number; configGeneration: number};

/** 统计单窗口情绪样本中正向、中性与负向标签的分布计数。 */
function sentimentCounts(evidence: GroupEvidence, samples: SentimentSignal[]) {
  const result = {window_start:evidence.window_start,window_end:evidence.window_end,
    sample_size:samples.length, positive:0, neutral:0, negative:0};
  for (const sample of samples) result[sample.label]++;
  return result;
}

/**
 * 读取当期与上期双窗口样本并调用外置情绪分类服务，计算负向占比趋势变化。
 * 非取消场景下的情绪服务失败统一降级返回 `null`，不阻断草稿主体生成。
 */
async function groupSentiment(event:H3Event, groupId:number, kind:GroupDraftKind, windowEnd:string,
  searchTerm:string | undefined, signal:AbortSignal) {
  try {
    const evidence = await withConnection(event,connection=>readGroupSentimentEvidence(event,connection,groupId,{
      lookbackDays:groupLookback(kind),windowEnd,...(searchTerm === undefined ? {} : {searchTerm,matchExcerpt:true}),
    }));
    const examples = [...evidence.current.examples,...evidence.previous.examples];
    const predictions = await classifySentimentTexts(examples.map(example=>example.excerpt),signal);
    signal.throwIfAborted();
    if (!predictions) return null;
    const partition = evidence.current.examples.length;
    const current = sentimentCounts(evidence.current,predictions.slice(0,partition));
    const previous = sentimentCounts(evidence.previous,predictions.slice(partition));
    return { digest:groupSentimentDigest(evidence),result:{status:'available',current,previous,
      negative_share_change:current.sample_size && previous.sample_size
        ? current.negative/current.sample_size - previous.negative/previous.sample_size : null}};
  } catch {
    signal.throwIfAborted();
    return null;
  }
}

/**
 * 执行通过预检的群运营草稿生成核心流程：
 * 1) 提案轮要求模型选择工具（并可提出 `search_term`）；
 * 2) 按最终检索词回查证据并按需拉取情绪趋势；
 * 3) 按上下文预算动态裁剪示例（必要时回退情绪工具）后生成最终草稿并持久化。
 */
async function generateApprovedGroupDraft(
  event: H3Event, id: string, request: GroupDraftRequest, signal: AbortSignal, actor: number,
  initial: DraftEvidence, load: (searchTerm?: string) => Promise<DraftEvidence>, audit: AiRunAudit,
) {
  signal.throwIfAborted();
  if (!initial.evidence.examples.length) return {status:'insufficient_evidence', message:null} as const;
  let selection: ReturnType<AiModelRouter['select']>;
  let transport: AiInferenceTransport;
  let calls: AiInferenceResult['toolCalls'];
  let toolsUsed: string[];
  let searchTerm = request.search_term;
  let budget: number;
  const sentiment = sentimentEnabled();
  let availableTools = sentiment ? [...groupDraftTools,communitySentimentTool] : groupDraftTools;
  const messages = [
    {role:'system',content:groupDraftSystem(request.kind,sentiment)},
    {role:'user',content:encodeGroupDraftInput({kind:request.kind,
      ...(searchTerm === undefined ? {} : {search_term:searchTerm})})},
  ];
  // 阶段一：配置检查、配额扣减（提案 + 终稿共 2 单位）及首轮工具调用提案。
  audit.stage = 'configuration';
  try {
    selection = (await configuredModelRouter()).select('agent', ['tools']);
    audit.configRevision = selection.configurationRevision;
    budget = Math.min(16384, selection.contextWindowTokens - selection.maxOutputTokens - 512);
    let packet = {messages, tools:availableTools};
    // 若附带情绪工具后初始提案包超预算，先自动摘除情绪工具以保留核心群运营工具。
    if (sentiment && Buffer.byteLength(encodeGroupDraftInput(packet)) + 64 > budget) {
      availableTools = groupDraftTools;
      messages[0] = {role:'system',content:groupDraftSystem(request.kind)};
      packet = {messages,tools:availableTools};
    }
    if (Buffer.byteLength(encodeGroupDraftInput(packet)) + 64 > budget) throw new Error();
    transport = new AiInferenceTransport(reference => process.env[reference]);
    signal.throwIfAborted();
    audit.stage = 'quota';
    await requireAiModelQuota(event, actor, 2);
    signal.throwIfAborted();
    audit.stage = 'proposal';
    const reply = await transport.infer(selection, packet, signal);
    calls = reply.toolCalls;
    toolsUsed = calls.map(call => call.name);
    if (reply.finishReason !== 'tool-calls' || !validGroupDraftTools(toolsUsed) ||
        toolsUsed.some(name=>!availableTools.some(tool=>tool.name === name))) throw new Error();
    // 严格校验工具参数：仅示例查询工具允许携带 `search_term`，且不得篡改用户显式指定的关键词。
    for (const call of calls) {
      const keys = Object.keys(call.arguments);
      if (!keys.length) continue;
      const term = call.arguments.search_term;
      if (call.name !== groupDraftExamplesTool || keys.length !== 1 ||
          keys[0] !== 'search_term' || !validGroupSearchTerm(term) ||
          (request.search_term !== undefined && term !== request.search_term)) throw new Error();
      searchTerm = term;
    }
  } catch (error) {
    if (error instanceof AiQuotaError) throw error;
    throw new GroupDraftUnavailable();
  }

  // 阶段二：依据最终检索词重新采集数据库证据，复核技能代次，并按模型诉求补充社区情绪趋势。
  signal.throwIfAborted();
  audit.stage = 'evidence';
  const {evidence, configGeneration, groupId} = await load(searchTerm);
  signal.throwIfAborted();
  if (configGeneration !== initial.configGeneration) v2Conflict('会话已变更，请重试');
  if (!evidence.examples.length) return {status:'insufficient_evidence', message:null} as const;
  audit.toolCount = toolsUsed.length;
  const wantsSentiment = toolsUsed.includes(communitySentimentTool.name);
  let sentimentResult = wantsSentiment ? await groupSentiment(event,groupId,request.kind,evidence.window_end,searchTerm,signal) : null;
  if (wantsSentiment && !sentimentResult) toolsUsed = toolsUsed.filter(name=>name !== communitySentimentTool.name);

  // 阶段三：回填工具结果并按上下文预算适配样本条数（必要时降级情绪载荷），生成最终草稿。
  let draft: string;
  try {
    const nextPacket = () => ({
      messages: [...messages, {role:'assistant',content:'',toolCalls:calls}, ...calls.map(call => ({
        role:'tool', toolCallId:call.id,
        content:encodeGroupDraftInput(call.name === communitySentimentTool.name ? sentimentResult?.result ?? {status:'unavailable'} : {
          window_start:evidence.window_start, window_end:evidence.window_end,
          ...(call.name === groupDraftExamplesTool ? {examples:evidence.examples} :
            {posts_count:evidence.posts_count,comments_count:evidence.comments_count}),
        }),
      }))],
    });
    const exceedsBudget = (packet: ReturnType<typeof nextPacket>) => Buffer.byteLength(encodeGroupDraftInput(packet)) + 64 > budget;
    // 在至少保留 1 条示例的前提下从尾部逐步裁剪示例，使完整工具消息符合上下文预算。
    const fitExamples = () => {
      let packet = nextPacket();
      while (evidence.examples.length > 1 && exceedsBudget(packet)) {
        evidence.examples = evidence.examples.slice(0,-1);
        packet = nextPacket();
      }
      return packet;
    };
    const originalExamples = evidence.examples;
    let packet = fitExamples();
    // 若包含情绪结果时即便只剩 1 条示例仍超预算，则移除情绪工具并恢复原始示例集重新适配。
    if (wantsSentiment && exceedsBudget(packet)) {
      calls = calls.filter(call=>call.name !== communitySentimentTool.name);
      toolsUsed = toolsUsed.filter(name=>name !== communitySentimentTool.name);
      sentimentResult = null;
      messages[0] = {role:'system',content:groupDraftSystem(request.kind)};
      evidence.examples = originalExamples;
      packet = fitExamples();
    }
    if (exceedsBudget(packet)) throw new Error();
    audit.stage = 'inference';
    // 无情绪依赖时开启流式增量回传；包含情绪统计时使用整包校验后再落库返回。
    const reply = await transport.infer(selection, packet, signal, sentimentResult ? undefined : generationDeltas(event));
    if (reply.finishReason !== 'stop' || reply.toolCalls.length || !reply.text.trim() ||
        !reply.text.isWellFormed() || Buffer.byteLength(reply.text) > 8192) throw new Error();
    draft = reply.text;
  } catch {
    throw new GroupDraftUnavailable();
  }
  // 阶段四：携带主证据与情绪双摘要持久化至会话表，并在写事务内完成最终一致性校验。
  signal.throwIfAborted();
  audit.stage = 'persist';
  const message = await withConnection(event, connection => appendGroupDraft(event, connection, id, {
    expectedSequence: request.expected_sequence, modelId: selection.profileId,
    ...(selection.modelVersion !== undefined ? { modelVersion: selection.modelVersion } : {}),
    configRevision: selection.configurationRevision, signal,
    draft: {version:1, kind:request.kind, window_end:evidence.window_end,
      source_digest:groupEvidenceDigest(evidence), example_count:evidence.examples.length,
      skill_generation:configGeneration, draft, tools_used:toolsUsed,
      ...(sentimentResult ? {sentiment_source_digest:sentimentResult.digest} : {}),
      ...(searchTerm === undefined ? {} : {search_term:searchTerm, match_excerpt:true})},
  }));
  return {status:'generated', message} as const;
}
