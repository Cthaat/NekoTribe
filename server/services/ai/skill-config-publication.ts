/**
 * AI 技能开关配置权威发布服务：在专用数据库连接上校验待启用技能集合，
 * 通过乐观锁代次原子更新 `n_ai_skill_config` 单例记录，供受控管理流程调用。
 */
import type oracledb from 'oracledb';
import writeContract from '../../../specifications/requirements/ai-skill-config-write.json';
import {requireFeatureSchema} from '~/server/database/readiness';
import {SkillRegistry} from './skill-selection';

/**
 * Privileged maintenance operation on a dedicated, otherwise idle connection.
 * Its caller must authenticate the operator; this function is not an HTTP endpoint.
 */
// 校验并发布新的已启用技能列表：先用 `SkillRegistry` 验证集合合法性，排序序列化后受 512 字节上限约束，
// 再按 `expectedGeneration` 执行首次插入或 CAS 更新，并显式区分并发冲突与提交不确定状态。
export async function publishSkillConfig(connection:oracledb.Connection,input:{expectedGeneration:number;enabled:unknown}):Promise<{generation:number;enabled:string[]}> {
  if(!input || !Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration<0 || input.expectedGeneration>=writeContract.maxGeneration) throw new Error('SKILL_CONFIG_INVALID_INPUT');
  let enabled:string[];
  try {
    // 借由 SkillRegistry 构造函数执行白名单、去重与未知技能校验。
    new SkillRegistry(input.enabled);
    if(!Array.isArray(input.enabled)) throw new Error();
    // 按字典序规范化存储，确保持久化表示确定且稳定。
    enabled=[...input.enabled].sort();
  } catch {throw new Error('SKILL_CONFIG_INVALID_INPUT')}
  const encoded=JSON.stringify(enabled);
  if(Buffer.byteLength(encoded,'utf8')>512) throw new Error('SKILL_CONFIG_INVALID_INPUT');
  try {await requireFeatureSchema(connection,'ai-skills')} catch {throw new Error('SKILL_CONFIG_WRITE_FAILED')}
  let result:oracledb.Result<unknown>;
  try {
    result=input.expectedGeneration===0
      ? await connection.execute(writeContract.queries.insert,{enabled_ids:encoded},{autoCommit:false})
      : await connection.execute(writeContract.queries.update,{enabled_ids:encoded,expected_generation:input.expectedGeneration},{autoCommit:false});
  } catch (error) {
    try {await connection.rollback()} catch {throw new Error('SKILL_CONFIG_WRITE_FAILED')}
    // 首次发布遇到 ORA-00001 唯一键冲突，说明已有其他维护进程抢先初始化配置行。
    if(input.expectedGeneration===0 && typeof error==='object' && error!==null &&
      ('errorNum' in error && error.errorNum===1 || 'code' in error && error.code==='ORA-00001')) {
      throw new Error('SKILL_CONFIG_CONFLICT');
    }
    throw new Error('SKILL_CONFIG_WRITE_FAILED');
  }
  // 更新未命中期望代次时回滚并上报乐观锁冲突。
  if(result.rowsAffected!==1) {
    try {await connection.rollback()} catch {throw new Error('SKILL_CONFIG_WRITE_FAILED')}
    throw new Error('SKILL_CONFIG_CONFLICT');
  }
  // commit 抛错时事务结果可能已在数据库生效，返回不确定状态禁止静默重试。
  try {await connection.commit()} catch {throw new Error('SKILL_CONFIG_COMMIT_UNCERTAIN')}
  return {generation:input.expectedGeneration+1,enabled};
}
