/**
 * 公共 AI 术语目录权威校验服务：计算与 JSON 字段顺序无关的规范目录摘要，
 * 并在每次请求中直查数据库唯一激活权威行，杜绝缓存降级或未批准目录生效。
 */
import {createHash} from 'node:crypto';
import type {H3Event} from 'h3';
import oracledb from 'oracledb';
import {requireFeatureSchema} from '~/server/database/readiness';
import {v2Auth} from '~/server/utils/v2';
import {parseTermsCatalog} from './public-terms-source';

/** Hash the validated, canonically ordered catalog, independently of JSON ordering. */
// 对经规范化解析排序的术语目录进行长度前缀编码并计算 SHA-256，防止不同序列化或边界拼接碰撞。
export function termsCatalogDigest(raw:unknown):string {
  const hash=createHash('sha256').update('neko-ai-terms-catalog-v1\0','utf8');
  for(const row of parseTermsCatalog(raw)) {
    for(const value of [String(row.id),row.version]) hash.update(`${Buffer.byteLength(value,'utf8')}:`,'utf8').update(value,'utf8');
  }
  return hash.digest('hex');
}

/** Read the durable authority for each request; do not fall back to cache or local version. */
// 直连 Oracle 校验 `n_ai_terms_active` 单例权威行与本地目录摘要、启用状态及代次范围一致；
// 可通过 `options.lock` 启用 `FOR UPDATE WAIT 5` 行锁以串行化并发发布或敏感校验。
export async function readTermsAuthority(event:H3Event,connection:oracledb.Connection,raw:unknown,options:{lock?:boolean}={}):Promise<{digest:string;generation:number}> {
  v2Auth(event);
  try {
    const digest=termsCatalogDigest(raw);
    await requireFeatureSchema(connection,'ai-terms');
    const result=await connection.execute<{CATALOG_DIGEST:unknown;GENERATION:unknown;ENABLED:unknown}>(
      `SELECT catalog_digest, generation, enabled FROM n_ai_terms_active WHERE singleton_id = :singleton_id${options.lock?' FOR UPDATE WAIT 5':''}`,
      {singleton_id:1},{outFormat:oracledb.OUT_FORMAT_OBJECT}
    );
    if(result.rows?.length!==1) throw new Error('invalid authority');
    const row=result.rows[0];
    // 必须严格满足摘要匹配、已启用（enabled=1）及安全正整数代次约束。
    if(!row || row.CATALOG_DIGEST!==digest || row.ENABLED!==1 || typeof row.GENERATION!=='number' || !Number.isSafeInteger(row.GENERATION) || row.GENERATION<1 || row.GENERATION>999_999_999_999_999) throw new Error('invalid authority');
    return {digest,generation:row.GENERATION};
  } catch {
    // 任意解析、Schema 或数据库异常均统一收敛为权威不可用错误，防止泄露内部状态。
    throw new Error('TERMS_AUTHORITY_UNAVAILABLE');
  }
}
