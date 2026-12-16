/**
 * AI 写作对话回复应用服务：
 * 结合用户个人提供方配置与平台默认模型路由，装配会话加载、技能鉴权、配额预扣、
 * SSE 增量推理与助手消息持久化，并贯穿全链路记录 `AiRunAudit`。
 */
import type { H3Event } from 'h3';
import type oracledb from 'oracledb';
import { v2Auth, v2Connection, v2ServerError } from '~/server/utils/v2';
import { requireAiModelQuota } from '~/server/utils/ai-model-quota';
import { appendAssistantMessage, listRecentConversationMessages, readConversation } from './conversation-store';
import type { AiModelRouter } from './model-configuration.ts';
import { configuredModelRouter } from './model-source.ts';
import { AiInferenceTransport } from './inference-transport.ts';
import { runWritingTurn, WritingTurnError } from './writing-turn.ts';
import { selectConfiguredConversationSkill } from './skill-conversation';
import { AiRunAudit } from './run-audit';
import { generationDeltas } from './stream-response';
import { personalWritingKeyReference, personalWritingProvider } from './user-provider';

/** 申请并管理短生命周期 Oracle 连接；获取或关闭失败均统一转换为 500。 */
async function withConnection<T>(event:H3Event, action:(connection:oracledb.Connection)=>Promise<T>):Promise<T> {
  let connection:oracledb.Connection;
  try {connection=await v2Connection(event);} catch {v2ServerError();}
  try {return await action(connection);}
  finally {try {await connection.close();} catch {v2ServerError();}}
}
/** Resolve the provider through the authenticated writer's saved account settings. */
// 为指定写作对话生成下一条助手回复：优先使用用户启用的个人提供方，将加载、推理与写回拆分为无交叉事务的独立阶段。
export async function generateWritingReply(event:H3Event,id:string,configuration?:string,signal?:AbortSignal,skillId: 'writing-draft' | null = null,expectedSequence?:number) {
  const actor=v2Auth(event);
  let router:Pick<AiModelRouter,'select'>;
  let credential:string|undefined;
  try {
    const personal = await personalWritingProvider(event,actor.userId);
    // 用户显式启用了个人提供方但凭据失效时，直接失败而不静默回落到平台公共提供方。
    if (personal?.kind === 'unusable') throw new WritingTurnError('PROVIDER_FAILED');
    if (personal?.kind === 'personal') {
      router = {select:()=>personal.selection};
      credential = personal.credential;
    } else router=await configuredModelRouter(configuration);
  } catch {throw new WritingTurnError('PROVIDER_FAILED');}
  // 凭据解析器：个人模型命中虚拟 key 引用时返回解封后的个人密钥，否则从环境变量读取平台密钥。
  const transport=new AiInferenceTransport(reference=>
    credential !== undefined && reference === personalWritingKeyReference ? credential : process.env[reference]);
  let skillGeneration:number|undefined;
  let configRevision=0;
  const audit: { current?: AiRunAudit } = {};
  const turn=runWritingTurn({
    router:{select:(...args)=>{
      const selection=router.select(...args);
      configRevision=selection.configurationRevision;
      return selection;
    }},
    // 阶段一：独立连接读取会话元数据与近期消息，并校验写作技能授权后立即释放连接。
    load:()=>withConnection(event,async connection=>{
      const conversation=await readConversation(event,connection,id);
      const messages=await listRecentConversationMessages(event,connection,id);
      if(conversation.purpose==='writing') {
        const selected=await selectConfiguredConversationSkill(event,connection,{ownerUserId:actor.userId,purpose:conversation.purpose,groupId:conversation.group_id},skillId);
        skillGeneration=selected.configGeneration;
        audit.current=new AiRunAudit(event,'writing_draft',skillGeneration,skillId ? 'explicit' : 'purpose-default');
        audit.current.configRevision=configRevision;
      }
      return {purpose:conversation.purpose,messages};
    }),
    // 阶段二：推理前预扣 1 次 AI 模型配额。
    reserve:()=>{
      if(audit.current) audit.current.stage='quota';
      return requireAiModelQuota(event,actor.userId,1);
    },
    // 阶段三：无数据库持锁状态下执行推理，并透传可选 SSE 增量回调实现流式输出。
    infer:(selection,input,cancel)=>{
      if(audit.current) audit.current.stage='inference';
      return transport.infer(selection,input,cancel,generationDeltas(event));
    },
    // 阶段四：新开连接校验 `expectedSequence` 与技能代次后追加写入助手消息。
    write:async input=>{
      if(audit.current) audit.current.stage='persist';
      try {
        return await withConnection(event,connection=>{
          if(skillGeneration===undefined) throw new WritingTurnError('PROVIDER_FAILED');
          return appendAssistantMessage(event,connection,id,{...input,skillGeneration,signal});
        });
      } catch (error) {
        // 写入阶段若因上游 AbortSignal 取消而失败，统一映射为 `CANCELLED` 供路由层识别。
        if(signal?.aborted && error===signal.reason) throw new WritingTurnError('CANCELLED');
        throw error;
      }
    }
  },signal,expectedSequence);
  try {
    const saved=await turn;
    audit.current?.finish('generated');
    return saved;
  } catch(error) {
    audit.current?.fail(error,signal);
    throw error;
  }
}
