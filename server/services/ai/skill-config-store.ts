/**
 * AI 技能开关配置持久化读取服务：直连 Oracle 读取 `n_ai_skill_config` 单例表，
 * 提供无锁常规加载与 `FOR UPDATE NOWAIT` 事务锁加载，配置损坏或缺失时一律 fail-closed。
 */
import type {H3Event} from 'h3';
import oracledb from 'oracledb';
import {requireFeatureSchema} from '~/server/database/readiness';
import {v2Auth} from '~/server/utils/v2';
import {SkillRegistry} from './skill-selection';

/** Authenticated, uncached read. Missing or corrupt configuration enables nothing. */
// 读取当前已生效的技能注册表快照（无缓存、不加行锁），适用于常规 AI 请求入口与运维巡检。
export async function loadSkillRegistry(event:H3Event,connection:oracledb.Connection):Promise<{generation:number;registry:SkillRegistry}> {
  return readSkillRegistry(event,connection,false);
}

/** Caller owns the transaction and must commit or roll back promptly. Never hold this lock during inference. */
// 以 `FOR UPDATE NOWAIT` 立即加锁读取技能配置，确保高敏感写入前技能代次未被并发修改；严禁在模型推理期间持锁。
export async function lockSkillRegistry(event:H3Event,connection:oracledb.Connection):Promise<{generation:number;registry:SkillRegistry}> {
  return readSkillRegistry(event,connection,true);
}

/**
 * 校验用户鉴权与 `ai-skills` Schema 就绪后读取配置单例行，验证代次与负载字节上限并构造 `SkillRegistry`。
 * 任意缺失、锁冲突或解析错误均统一收敛为 `SKILL_CONFIG_UNAVAILABLE`。
 */
async function readSkillRegistry(event:H3Event,connection:oracledb.Connection,lock:boolean):Promise<{generation:number;registry:SkillRegistry}> {
  v2Auth(event);
  try {
    await requireFeatureSchema(connection,'ai-skills');
    const result=await connection.execute<{GENERATION:unknown;ENABLED_IDS:unknown}>(
      `SELECT generation, enabled_ids FROM n_ai_skill_config WHERE singleton_id = :singleton_id${lock?' FOR UPDATE NOWAIT':''}`,
      {singleton_id:1},{outFormat:oracledb.OUT_FORMAT_OBJECT}
    );
    if(result.rows?.length!==1) throw new Error();
    const row=result.rows[0];
    // 校验代次处于合法正整数范围且 JSON 字段不超过 512 字节，防止异常数据绕过白名单。
    if(!row || typeof row.GENERATION!=='number' || !Number.isSafeInteger(row.GENERATION) || row.GENERATION<1 || row.GENERATION>999_999_999_999_999 || typeof row.ENABLED_IDS!=='string' || Buffer.byteLength(row.ENABLED_IDS,'utf8')>512) throw new Error();
    return {generation:row.GENERATION,registry:new SkillRegistry(JSON.parse(row.ENABLED_IDS))};
  } catch {throw new Error('SKILL_CONFIG_UNAVAILABLE')}
}
