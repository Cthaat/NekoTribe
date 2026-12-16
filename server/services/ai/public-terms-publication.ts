/**
 * 公共 AI 术语目录权威发布/停用写服务：基于乐观锁代次（`expectedGeneration`）
 * 原子更新 `n_ai_terms_active` 单例权威行。仅供已鉴权的受控维护脚本/内部流程调用。
 */
import type oracledb from 'oracledb';
import {requireFeatureSchema} from '~/server/database/readiness';
import {termsCatalogDigest} from './public-terms-authority';

/** 术语权威变更指令：发布新目录（含首次初始化 `expectedGeneration=0`）或停用当前生效目录。 */
type Change = {action:'publish';expectedGeneration:number;catalog:unknown} | {action:'disable';expectedGeneration:number};
/** 权威变更成功后的新代次与启用状态快照。 */
type Result = {generation:number;digest:string;enabled:true} | {generation:number;enabled:false};
/** 乐观锁代次允许的最大安全值，防止整数溢出或超出表列精度。 */
const maxGeneration=999_999_999_999_999;

/**
 * Privileged maintenance operation on a dedicated connection with no prior work.
 * The caller authenticates and authorizes the operator; never expose directly to HTTP.
 */
// 在专用干净连接上以乐观锁方式发布或停用公共术语权威记录；
// 失败时明确区分输入非法、写入失败、并发代次冲突与提交结果不确定四类错误。
export async function changeTermsAuthority(connection:oracledb.Connection,change:Change):Promise<Result> {
  // 停用操作要求已存在有效记录，因此拒绝 `expectedGeneration === 0`。
  if(!change || !['publish','disable'].includes(change.action) || !Number.isSafeInteger(change.expectedGeneration) || change.expectedGeneration<0 || change.expectedGeneration>=maxGeneration || (change.action==='disable' && change.expectedGeneration===0)) throw new Error('TERMS_AUTHORITY_INVALID_INPUT');
  let digest:string|undefined;
  if(change.action==='publish') {
    // 写入前先验证目录契约并计算规范摘要，避免将非法目录写入权威表。
    try {digest=termsCatalogDigest(change.catalog)} catch {throw new Error('TERMS_AUTHORITY_INVALID_INPUT')}
  }
  try {await requireFeatureSchema(connection,'ai-terms')} catch {throw new Error('TERMS_AUTHORITY_WRITE_FAILED')}
  let result:oracledb.Result<unknown>;
  try {
    if(change.action==='publish' && change.expectedGeneration===0) {
      // 代次为 0 表示首次初始化权威行，借助 singleton_id=1 唯一主键防止并发双写。
      result=await connection.execute('INSERT INTO n_ai_terms_active (singleton_id,catalog_digest,generation,enabled) VALUES (1,:digest,1,1)',{digest},{autoCommit:false});
    } else if(change.action==='publish') {
      // 常规发布：按期望代次执行 CAS 更新并推进代次与启用标志。
      result=await connection.execute('UPDATE n_ai_terms_active SET catalog_digest=:digest,generation=generation+1,enabled=1,updated_at=CURRENT_TIMESTAMP WHERE singleton_id=1 AND generation=:expected_generation',{digest,expected_generation:change.expectedGeneration},{autoCommit:false});
    } else {
      // 停用目录：保持代次单调递增以使旧状态失效，并将 enabled 置 0。
      result=await connection.execute('UPDATE n_ai_terms_active SET generation=generation+1,enabled=0,updated_at=CURRENT_TIMESTAMP WHERE singleton_id=1 AND generation=:expected_generation',{expected_generation:change.expectedGeneration},{autoCommit:false});
    }
  } catch {
    try {await connection.rollback()} catch { /* dedicated connection must be discarded */ }
    throw new Error('TERMS_AUTHORITY_WRITE_FAILED');
  }
  // 影响行数不为 1 说明代次已被其他运维操作并发推进，回滚并报告乐观锁冲突。
  if(result.rowsAffected!==1) {
    try {await connection.rollback()} catch {throw new Error('TERMS_AUTHORITY_WRITE_FAILED')}
    throw new Error('TERMS_AUTHORITY_CONFLICT');
  }
  // A failed commit can already have reached Oracle; never retry automatically.
  try {await connection.commit()} catch {throw new Error('TERMS_AUTHORITY_COMMIT_UNCERTAIN')}
  return change.action==='publish' && digest!==undefined
    ? {generation:change.expectedGeneration+1,digest,enabled:true}
    : {generation:change.expectedGeneration+1,enabled:false};
}
