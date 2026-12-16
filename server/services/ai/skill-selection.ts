/**
 * AI 技能目录定义与选择注册表：声明平台内置技能、用途绑定与允许调用的工具白名单，
 * 并通过 `SkillRegistry` 强制校验服务端启用配置、用途作用域约束与实时鉴权回调。
 */
import type {ConversationPurpose} from './conversation-access';

/** 系统内置受控技能 ID 联合类型。 */
type SkillId='knowledge-answer'|'writing-draft'|'group-brief'|'moderation-advice';
/** 技能可声明使用的只读工具白名单标识。 */
type ToolId='public_search'|'public_statistics';
/** 单个内置技能的静态定义（用途与工具集合在代码期固化）。 */
type SkillDefinition={id:SkillId;version:1;purpose:ConversationPurpose;tools:readonly ToolId[]};
/** 技能运行所绑定的请求主体与对话作用域。 */
type Scope={actorId:number;purpose:ConversationPurpose;groupId:number|null};
/** 经注册表鉴权通过后的技能选择结果，标记由显式指定或按用途默认解析而来。 */
export type SkillSelection=Scope & {id:SkillId;version:1;selection:'explicit'|'purpose-default';tools:ToolId[]};
/** 内置技能静态目录：每个用途绑定唯一默认技能及最小权限工具集。 */
const catalog:readonly SkillDefinition[]=[
  {id:'knowledge-answer',version:1,purpose:'knowledge',tools:['public_search']},
  {id:'writing-draft',version:1,purpose:'writing',tools:[]},
  {id:'group-brief',version:1,purpose:'group',tools:['public_search','public_statistics']},
  {id:'moderation-advice',version:1,purpose:'moderation',tools:['public_search']}
];
/** 统一失败出口，避免向调用方泄露技能是否未启用、不存在或鉴权被拒的内部差异。 */
const unavailable=():never=>{throw new Error('SKILL_UNAVAILABLE')};

/** 将按用途聚合的启用标志展开为前端与运维界面所需的技能摘要列表。 */
export function summarizeAISkills(flags: Readonly<Record<ConversationPurpose, boolean>>) {
  return catalog.map(({ id, purpose, version }) => ({
    id, purpose, version, enabled: flags[purpose],
    explicit_selection: true
  }));
}

/** Config comes from trusted server settings, never from a model or request body. */
// 服务端技能注册表：持有已校验的启用技能集合，对外提供可用性摘要与带授权回调的技能解析。
export class SkillRegistry {
  private readonly enabled:ReadonlySet<SkillId>;
  constructor(enabled:unknown) {
    // 严格拒绝非数组、未知技能 ID 或重复项，确保配置损坏时 fail-closed。
    if(!Array.isArray(enabled) || enabled.some(value=>typeof value!=='string' || !catalog.some(skill=>skill.id===value)) || new Set(enabled).size!==enabled.length) unavailable();
    this.enabled=new Set(enabled as SkillId[]);
  }
  /** Public configuration snapshot; it grants no authority and omits unreleased skills. */
  // 返回面向用户界面的各用途技能开关视图（仅反映配置状态，不代表用户具备实际执行权限）。
  userAvailability() {
    return {
      knowledge:this.enabled.has('knowledge-answer'),
      writing:this.enabled.has('writing-draft'),
      group:this.enabled.has('group-brief'),
      moderation:this.enabled.has('moderation-advice')
    };
  }
  /** The callback must check current backend identity and scope; snapshots grant no authority. */
  // 校验主体与作用域参数并解析目标技能：要求用途匹配、技能已启用且 `authorize` 回调明确返回 `true`。
  async select(input:{actorId:number;purpose:ConversationPurpose;groupId:number|null;skillId:string|null},authorize:(scope:Scope)=>Promise<boolean>):Promise<SkillSelection> {
    // 校验主体 ID 范围及群组约束：仅 `group` 用途必须提供合法正整数 `groupId`，其余用途必须为 `null`。
    if(!input || !Number.isSafeInteger(input.actorId) || input.actorId<1 || input.actorId>9_007_199_254_740_991 || !catalog.some(skill=>skill.purpose===input.purpose) ||
      (input.purpose==='group' ? !Number.isSafeInteger(input.groupId) || input.groupId===null || input.groupId<1 || input.groupId>999_999_999_999_999 : input.groupId!==null) ||
      (input.skillId!==null && (typeof input.skillId!=='string' || !input.skillId))) unavailable();
    // 未指定 skillId 时回退到当前 purpose 对应的默认技能；显式指定时仍强制校验其用途与对话一致。
    const selected=catalog.find(skill=>input.skillId===null?skill.purpose===input.purpose:skill.id===input.skillId);
    if(!selected || selected.purpose!==input.purpose || !this.enabled.has(selected.id)) return unavailable();
    const scope:Scope={actorId:input.actorId,purpose:input.purpose,groupId:input.groupId};
    // 捕获鉴权回调中的所有异常并折叠为不可用，严格要求显式返回布尔值 `true`。
    let allowed=false;try {allowed=(await authorize({...scope}))===true} catch {return unavailable()}
    if(!allowed) return unavailable();
    return {...scope,id:selected.id,version:selected.version,selection:input.skillId===null?'purpose-default':'explicit',tools:[...selected.tools]};
  }
}
