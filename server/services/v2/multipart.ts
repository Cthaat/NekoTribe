// 分片上传路由基础设施与初始化服务：提供统一的 H3 请求边界封装（鉴权、128 KiB 严格 UTF-8 JSON 解析、
// Feature Schema 校验与错误收口）以及 S3 分片上传会话创建与失败补偿逻辑；上游供 `multipart/init` 与 `multipart/complete` 路由使用。
import { randomUUID } from 'node:crypto';
import type oracledb from 'oracledb';
import { defineEventHandler, getHeader, getRequestURL, setResponseHeader, type H3Event, isError } from 'h3';
import { getOracleConnection } from '../../utils/oracle';
import { readBoundedBody } from '../../utils/bounded-body';
import { requireFeatureSchema } from '../../database/readiness';
import type { SchemaFeature } from '../../database/schema.mjs';
import { v2Auth, v2BadRequest, v2Execute, v2NextId, v2Ok, v2Throw } from '../../utils/v2';
import { abortUpload, signedPlan, startUpload, storeBinding, uploadKeys, type Scope } from '../../storage/multipart-s3';

// 断言输入为非数组普通 JSON 对象，否则抛出 400。
export function object(value:unknown):Record<string,unknown> {
  if (!value || typeof value!=='object' || Array.isArray(value)) return v2BadRequest();
  return value as Record<string,unknown>;
}

// 断言输入为字符串且 UTF-8 字节长度不超过 max，否则抛出 400。
function limited(value:unknown,max:number) {
  if(typeof value!=='string' || Buffer.byteLength(value)>max) return v2BadRequest();
  return value;
}

// 构造分片上传 API 的统一 H3 事件处理器：执行登录鉴权、内容类型与请求体上限校验、Schema 门禁、异常收口与连接回收。
export function multipartHandler<T>(operation:(db:oracledb.Connection,owner:number,body:Record<string,unknown>,event:H3Event)=>Promise<T>, message:'upload initialized'|'media uploaded') {
  return defineEventHandler(async event=>{
    setResponseHeader(event,'Cache-Control','private, no-store');
    const {userId}=v2Auth(event);
    // 禁止携带多余查询参数，且强制要求请求体为 application/json。
    if (getRequestURL(event).search || getHeader(event,'content-type')?.split(';')[0]?.trim().toLowerCase()!=='application/json') v2BadRequest();
    let body:Record<string,unknown>;
    try {
      // 限制请求体不超过 128 KiB，并使用 fatal 模式严格拒绝非法 UTF-8 字节序列。
      const bytes=await readBoundedBody(event.node.req,128*1024);
      body=object(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
    } catch { return v2BadRequest(); }
    const db=await getOracleConnection().catch(()=>v2Throw(503,'媒体存储暂不可用'));
    let failed=false;
    try {
      // The authority branch owns the feature catalog; an absent feature fails closed.
      await requireFeatureSchema(db,'media-multipart' as SchemaFeature);
      return v2Ok(await operation(db,userId,body,event), message);
    } catch(error) {
      failed=true;
      // 仅透传规范的 v2 业务异常（code = statusCode * 100 + 1），底层存储/数据库错误统一收口为 503。
      if (isError(error) && error.data && typeof error.data === 'object' && 'code' in error.data &&
          error.data.code===error.statusCode*100+1) throw error;
      return v2Throw(503,'媒体存储暂不可用');
    } finally {
      // 若主流程成功但释放连接出错，按服务暂不可用上报；若主流程已失败则保留原错误。
      try { await db.close(); } catch { if (!failed) v2Throw(503,'媒体存储暂不可用'); }
    }
  });
}

// 严格白名单校验分片上传初始化参数：禁止未知字段、路径穿越/控制字符文件名、非法 MIME/SHA-256、超限大小（1B~500MiB）或非法作用域。
export function initFields(b:Record<string,unknown>) {
  if(Object.keys(b).some(k=>!['file_name','file_size','mime_type','sha256','access_scope','alt_text','description'].includes(k))) v2BadRequest();
  const file_name=limited(b.file_name,255),mime_type=limited(b.mime_type,100);
  const digest=b.sha256,size=b.file_size,scope=b.access_scope;
  if(!file_name.trim() || /^\.{1,2}$|[/\\\x00-\x1f\x7f]/.test(file_name) ||
     !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime_type) ||
     typeof digest!=='string' || !/^[0-9a-f]{64}$/.test(digest) ||
     typeof size!=='number' || !Number.isSafeInteger(size) || size<1 || size>524288000 ||
     (scope!=='public' && scope!=='chat' && scope!=='post')) return v2BadRequest();
  return {file_name,mime_type,digest,size,scope,alt_text:b.alt_text===undefined?null:limited(b.alt_text,500),
    description:b.description===undefined?null:limited(b.description,1000)};
}

// 初始化媒体上传会话：本地存储模式直接下发传统单请求上传端点，S3 模式则创建远端分片上传并返回预签名分片计划。
export async function initUpload(db:oracledb.Connection,owner:number,body:Record<string,unknown>) {
  const fields=initFields(body);
  if(fields.scope!=='public') await requireFeatureSchema(db,'media-access-scope');
  // 本地存储不走 S3 分片协议，指示客户端回退至对应的公开/私有直传接口。
  if(process.env.STORAGE_TYPE==='local') return {mode:'local',upload_path:fields.scope==='public'?'/api/v2/media':'/api/v2/media/private'};
  const store=storeBinding(), id=randomUUID(), media=await v2NextId(db,'seq_media_id');
  const key=uploadKeys(owner,media,id,fields.scope as Scope).staging;
  const providerId=await startUpload(key);
  let commitAttempted=false;
  try {
    // 生成各分片预签名上传 URL 及会话过期时间，并持久化 open 态上传会话。
    const plan=signedPlan(key,fields.size,providerId);
    await v2Execute(db,`INSERT INTO n_media_upload_sessions
      (upload_id,owner_id,access_scope,file_name,mime_type,expected_size,expected_sha256,alt_text,description,
       store_id,staging_key,provider_upload_id,state,media_id,expires_at)
      VALUES (:id,:owner,:scope,:file_name,:mime_type,:size,:digest,:alt_text,:description,
       :store,:key,:providerId,'open',:media,TO_TIMESTAMP(:expires,'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"'))`,
      {...fields,id,owner,store,key,providerId,media,expires:plan.expires_at},false);
    commitAttempted=true;
    await db.commit();
    return {mode:'s3',upload_id:id,...plan};
  } catch(err) {
    // 提交前失败时回滚数据库并尽力中止远端 S3 分片，避免孤儿分片堆积；commit 异常则告警留待对账。
    if(!commitAttempted) {
      await db.rollback();
      storeBinding(store);
      await abortUpload(key,providerId).catch(()=>console.warn('multipart abort pending',{id}));
    } else console.warn('multipart init commit requires reconciliation',{id});
    throw err;
  }
}
