/**
 * 对话作用域 AI 技能选择服务：将当前鉴权用户、刚从数据库加载的对话作用域与技能注册表串联，
 * 确保每次技能激活都基于最新配置快照与实时作用域授权，而非客户端声明的角色信息。
 */
import type {H3Event} from 'h3';
import type oracledb from 'oracledb';
import {v2Auth} from '~/server/utils/v2';
import {authorizeConversationScope,type ConversationScope} from './conversation-access';
import {SkillRegistry,type SkillSelection} from './skill-selection';
import {loadSkillRegistry} from './skill-config-store';

/** Scope must come from a freshly loaded conversation, not client-supplied role claims. */
// 在给定的 `SkillRegistry` 实例中按对话作用域与可选 `skillId` 选择技能，并通过 `authorizeConversationScope` 复核访问权限。
export async function selectConversationSkill(event:H3Event,connection:oracledb.Connection,registry:SkillRegistry,scope:ConversationScope,skillId:string|null):Promise<SkillSelection> {
  const actor=v2Auth(event);
  // 拷贝作用域对象，避免后续异步鉴权期间外部引用篡改原始属性。
  const checkedScope:ConversationScope={...scope};
  return registry.select({actorId:actor.userId,purpose:checkedScope.purpose,groupId:checkedScope.purpose === 'group' ? checkedScope.groupId : null,skillId},async()=>{
    await authorizeConversationScope(event,connection,checkedScope);
    return true;
  });
}

/** Each request reads the shared configuration; the snapshot is not a lasting grant. */
// 每次请求实时从数据库加载最新技能注册表配置后再执行对话技能选择，并返回配置代次供审计记录。
export async function selectConfiguredConversationSkill(event:H3Event,connection:oracledb.Connection,scope:ConversationScope,skillId:string|null):Promise<{skill:SkillSelection;configGeneration:number}> {
  v2Auth(event);
  const checkedScope:ConversationScope={...scope};
  const {registry,generation}=await loadSkillRegistry(event,connection);
  const skill=await selectConversationSkill(event,connection,registry,checkedScope,skillId);
  return {skill,configGeneration:generation};
}
