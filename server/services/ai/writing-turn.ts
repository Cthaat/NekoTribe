/**
 * AI 写作单回合无状态编排内核：
 * 负责校验会话消息历史与序号乐观锁、在安全字节预算内逆向截取对话窗口、
 * 调用注入的配额与推理依赖，并在严格校验模型输出后触发持久化写入。
 */
import type { AiModelRouter, AiModelSelection } from './model-configuration.ts';
import type { AiInferenceResult } from './inference-transport.ts';

/** 从会话存储加载的原始消息行。 */
type Message = { sequence_no:number; role:string; content:string };
/** 提交给模型推理接口的标准化消息项。 */
type TurnMessage = { role:'system'|'user'|'assistant'; content:string };
/** 写回会话存储时附带的模型溯源与乐观锁期望序号。 */
type WriteInput = { content:string; expectedSequence:number; modelId:string; modelVersion?:string; configRevision:number };

/** 写作回合外部依赖契约，使核心上下文裁剪与状态校验可脱离数据库和网络独立测试。 */
export interface WritingDependencies<T> {
  router: Pick<AiModelRouter,'select'>;
  load: () => Promise<{purpose:string;messages:Message[]}>;
  reserve?: () => Promise<void>;
  infer: (selection:AiModelSelection, input:{messages:TurnMessage[]}, signal?:AbortSignal) => Promise<Pick<AiInferenceResult,'text'|'toolCalls'|'finishReason'>>;
  write: (input:WriteInput) => Promise<T>;
}

/** 写作回合强类型业务错误，区分上下文异常、超长、上游故障、取消与序号并发冲突。 */
export class WritingTurnError extends Error {
  constructor(readonly code:'INVALID_CONTEXT'|'CONTEXT_TOO_LARGE'|'PROVIDER_FAILED'|'CANCELLED'|'SEQUENCE_CONFLICT') {
    super(code); this.name='WritingTurnError';
  }
}

/** 写作场景固定系统提示词：限定仅生成可审阅草稿与建议，不得声称已发布。 */
const system='你是写作助手。根据用户提供的内容提供可审阅的草稿和修改建议；不要假装已发布或执行任何操作。';

/** Caller supplies server-authorized store functions; never holds a DB transaction across inference. */
// 执行一次写作对话回合：依次完成模型选择、消息历史一致性检验、逆向窗口裁剪、配额预扣、推理及落库。
export async function runWritingTurn<T>(deps:WritingDependencies<T>, signal?:AbortSignal, expectedSequence?:number):Promise<T> {
  if(signal?.aborted) throw new WritingTurnError('CANCELLED');
  const selection=deps.router.select('writing');
  if(selection.configurationRevision>999999999999999) throw new WritingTurnError('INVALID_CONTEXT');
  const loaded=await deps.load();
  if(loaded.purpose!=='writing' || !Array.isArray(loaded.messages) || loaded.messages.length>50) throw new WritingTurnError('INVALID_CONTEXT');
  // 逐条校验消息序号严格单调递增、角色限定为 user/assistant 且内容非空。
  let previous=0;
  for(const message of loaded.messages) {
    if(!Number.isSafeInteger(message.sequence_no) || message.sequence_no<=previous ||
       !['user','assistant'].includes(message.role) || typeof message.content!=='string' || !message.content) throw new WritingTurnError('INVALID_CONTEXT');
    previous=message.sequence_no;
  }
  const last=loaded.messages[loaded.messages.length-1];
  // 若调用方传入期望序号，验证会话末条正是该序号的用户消息，防止并发追加导致重复回复。
  if(expectedSequence !== undefined && (last?.sequence_no !== expectedSequence || last.role !== 'user')) throw new WritingTurnError('SEQUENCE_CONFLICT');
  if(!last || last.role!=='user') throw new WritingTurnError('INVALID_CONTEXT');
  // Upper bound based on UTF-8 bytes plus reserved template/role overhead, not a tokenizer claim.
  let budget=Math.min(16384,selection.contextWindowTokens-selection.maxOutputTokens-512)-Buffer.byteLength(system,'utf8');
  const selected:TurnMessage[]=[];
  // 从最新一条消息向前累加填充上下文窗口，优先保留近期轮次，遇到超预算即停止回溯。
  for(let i=loaded.messages.length-1;i>=0;i--) {
    const message=loaded.messages[i]!;
    const cost=Buffer.byteLength(message.content,'utf8')+16;
    if(cost>budget) break;
    budget-=cost;
    selected.unshift({role:message.role as 'user'|'assistant',content:message.content});
  }
  // 即使最新一条用户消息也无法装入上下文预算时明确报错，避免发出空对话推理。
  if(!selected.length) throw new WritingTurnError('CONTEXT_TOO_LARGE');
  if(signal?.aborted) throw new WritingTurnError('CANCELLED');
  await deps.reserve?.();
  if(signal?.aborted) throw new WritingTurnError('CANCELLED');
  let answer:Pick<AiInferenceResult,'text'|'toolCalls'|'finishReason'>;
  try {answer=await deps.infer(selection,{messages:[{role:'system',content:system},...selected]},signal);}
  catch {throw new WritingTurnError(signal?.aborted?'CANCELLED':'PROVIDER_FAILED');}
  if(signal?.aborted) throw new WritingTurnError('CANCELLED');
  // 校验推理结果：必须自然停止、无工具调用、正文非空且不超过 64 KiB。
  if(answer.finishReason!=='stop' || answer.toolCalls.length!==0 || !answer.text || Buffer.byteLength(answer.text,'utf8')>65536) throw new WritingTurnError('PROVIDER_FAILED');
  return deps.write({content:answer.text,expectedSequence:last.sequence_no,modelId:selection.profileId,configRevision:selection.configurationRevision,
    ...(selection.modelVersion !== undefined ? {modelVersion:selection.modelVersion} : {})});
}
