// S3 分片上传完成与媒体资产原子发布服务：由 `multipart.ts` 的 `multipartHandler` 承载。
// 基于租约纪元（lease_epoch + lease_until）与分片回执指纹（receipt_sha256）实现并发互斥、幂等重入与崩溃接管，
// 完成远端分片合并、对象哈希与格式校验、衍生图生成及数据库原子提交，并在提交后尽力清理暂存对象。
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type oracledb from 'oracledb';
import { getRouterParam, type H3Event } from 'h3';
import { v2BadRequest, v2Conflict, v2Execute, v2NotFound, v2One, v2Throw } from '../../utils/v2';
import { v2MapMedia } from '../../models/v2';
import { buildPublicUrlForKey, ensureStorageTempDir } from '../../storage';
import { requireFeatureSchema } from '../../database/readiness';
import { PART_BYTES, storeBinding, uploadKeys, uuid4, type Scope } from '../../storage/multipart-s3';
import { assemble, InventoryConflict, type Part } from '../../storage/multipart-inventory';
import { verifiedObjects } from '../../storage/multipart-objects';
import { InvalidMedia } from '../../storage/multipart-zip';
import { requestS3 } from '../../storage/providers/s3-request';
import { object } from './multipart';

// 校验并解析客户端提交的分片完成清单：请求体仅允许含 `parts` 字段，共 1~63 片且编号从 1 连续递增，
// 每片 ETag 须为带双引号且不含换行符的合法字符串（不超过 256 个 Unicode 码点）。
export function readParts(body:Record<string,unknown>) {
  if(Object.keys(body).length!==1 || !Array.isArray(body.parts) || !body.parts.length || body.parts.length>63) return v2BadRequest();
  return body.parts.map((item:unknown,i:number):Part=>{
    const p=object(item);
    if(Object.keys(p).length!==2 || p.part_number!==i+1 || typeof p.etag!=='string' ||
      [...p.etag].length>256 || !/^"[^"\r\n]+"$/.test(p.etag)) return v2BadRequest();
    return {part_number:i+1,etag:p.etag};
  });
}
// Oracle 侧 UTC 当前时间表达式与租约围栏条件（绑定会话 ID、所有者、回执哈希及当前租约纪元）。
const utc='SYS_EXTRACT_UTC(SYSTIMESTAMP)';
const fence="upload_id=:id AND owner_id=:owner AND state='verifying' AND receipt_sha256=:receipt AND lease_epoch=:epoch";
const unavailable=()=>v2Throw(503,'媒体存储暂不可用');

// 查询已发布就绪的媒体资产并映射为对外媒体模型。
async function readyAsset(db:oracledb.Connection,owner:number,media:number) {
  const row=await v2One(db,"SELECT * FROM n_media_assets WHERE owner_user_id=:owner AND media_id=:media AND status='ready'",{owner,media});
  if(!row) return v2NotFound();
  return v2MapMedia(row);
}

// 完成指定分片上传会话并发布媒体资产：支持已完成会话的幂等返回，以及租约超时后的同回执恢复接管。
export async function completeUpload(db:oracledb.Connection,owner:number,body:Record<string,unknown>,event:H3Event) {
  const id=getRouterParam(event,'upload_id') ?? '';
  if(!uuid4.test(id)) return v2BadRequest();
  const parts=readParts(body);
  // 对有序 (part_number, etag) 列表计算 SHA-256 回执指纹，用于幂等比对和防止并发提交冲突清单。
  const receipt=createHash('sha256').update(JSON.stringify(parts.map(p=>[p.part_number,p.etag]))).digest('hex');
  const row=await v2One(db,`SELECT s.*, CASE WHEN expires_at<=${utc} THEN 1 ELSE 0 END expired,
    CASE WHEN lease_until<=${utc} THEN 1 ELSE 0 END reclaim FROM n_media_upload_sessions s
    WHERE upload_id=:id AND owner_id=:owner`,{id,owner});
  // 会话不存在、已被拒/过期，或仍处于 open 但超过上传有效期时统一返回 404。
  if(!row || ['expired','rejected'].includes(String(row.STATE)) || (row.STATE==='open' && row.EXPIRED===1)) return v2NotFound();
  const scope=String(row.ACCESS_SCOPE) as Scope,media=Number(row.MEDIA_ID),size=Number(row.EXPECTED_SIZE);
  if(scope!=='public') await requireFeatureSchema(db,'media-access-scope');
  // 校验分片总数与按固定分片大小计算的预期分片数严格一致。
  if(parts.length!==Math.ceil(size/PART_BYTES)) return v2BadRequest();
  // 幂等分支：会话已完成时，回执一致直接返回既有资产，回执不同说明客户端清单冲突返回 409。
  if(row.STATE==='complete') {
    const ready=await readyAsset(db,owner,media);
    if(row.RECEIPT_SHA256!==receipt) return v2Conflict();
    return ready;
  }
  // 若已有其他 worker 正在 verifying，仅允许同回执且租约已过期（reclaim=1）的接管请求继续。
  const recovering=row.STATE==='verifying';
  if(recovering && (row.RECEIPT_SHA256!==receipt || row.RECLAIM!==1)) return v2Conflict();
  const store=storeBinding(String(row.STORE_ID)),keys=uploadKeys(owner,media,id,scope);
  // 防御元数据篡改或存储绑定错位：重算后的 staging key 必须与会话记录一致且存在远端 uploadId。
  if(keys.staging!==row.STAGING_KEY || typeof row.PROVIDER_UPLOAD_ID!=='string' || !row.PROVIDER_UPLOAD_ID) return unavailable();
  const previous=Number(row.LEASE_EPOCH),epoch=previous+1;
  const gate={id,owner,receipt,epoch};
  // CAS 原子抢占校验租约：递增 lease_epoch 并授予 5 分钟租约窗口，同时允许未过期 open 或租约超时的同回执 verifying 迁入。
  const claimed=await v2Execute(db,`UPDATE n_media_upload_sessions SET state='verifying',receipt_sha256=:receipt,
    lease_epoch=lease_epoch+1,lease_until=${utc}+INTERVAL '5' MINUTE WHERE upload_id=:id AND owner_id=:owner
    AND lease_epoch=:previous AND ((state='open' AND expires_at>${utc}) OR
    (state='verifying' AND lease_until<=${utc} AND receipt_sha256=:receipt))`,{id,owner,receipt,previous});
  if(claimed!==1) {
    // 抢占失败时回查最新状态，区分已过期/拒绝（404）、已被并发请求完成（幂等返回）与其他并发冲突（409）。
    const state=await v2One(db,`SELECT state,receipt_sha256,CASE WHEN expires_at<=${utc} THEN 1 ELSE 0 END expired
      FROM n_media_upload_sessions WHERE upload_id=:id AND owner_id=:owner`,{id,owner});
    if(!state || (state.STATE==='open' && state.EXPIRED===1) || ['rejected','expired'].includes(String(state.STATE))) return v2NotFound();
    if(state.STATE==='complete' && state.RECEIPT_SHA256===receipt) return readyAsset(db,owner,media);
    return v2Conflict();
  }
  // 租约围栏断言：在耗时对象处理的关键节点复验当前纪元仍持有有效租约，防止旧 worker 脑裂覆盖。
  const assertEpoch=async()=>{
    if(!await v2One(db,`SELECT 1 FROM n_media_upload_sessions WHERE ${fence} AND lease_until>${utc}`,gate)) v2Conflict();
  };
  let commitAttempted=false,dir:string|undefined;
  try {
    // 创建隔离临时目录，在 S3 端组装分片并校验文件 SHA-256、真实 MIME 与衍生缩略图/中图。
    dir=await mkdtemp(join(await ensureStorageTempDir(),'complete-'));
    storeBinding(store);
    await assemble(keys.staging,row.PROVIDER_UPLOAD_ID,size,parts,recovering);
    const checked=await verifiedObjects({store,owner,media,id,scope,size,expected:String(row.EXPECTED_SHA256),
      staging:keys.staging},dir,recovering,assertEpoch);
    // 在租约围栏保护下推进会话为 complete，随后同事务写入 n_media_assets（非公开媒体走受保护代理路径）。
    const updated=await v2Execute(db,`UPDATE n_media_upload_sessions SET state='complete',lease_until=NULL
      WHERE ${fence} AND lease_until>${utc}`,gate,false);
    if(updated!==1) return v2Conflict();
    await v2Execute(db,`INSERT INTO n_media_assets
      (media_id,owner_user_id,${scope==='public'?'':'access_scope,'}media_type,file_name,storage_key,public_url,file_size,mime_type,
       width,height,duration,thumbnail_url,alt_text,description,blurhash,medium_storage_key,status)
      VALUES (:media,:owner,${scope==='public'?'':':scope,'}:kind,:name,:key,:url,:file_size,:mime,:width,:height,:duration,
      :thumb,:alt,:description,:hash,:medium,'ready')`,
      {media,owner,...(scope==='public'?{}:{scope}),kind:checked.type.mediaType,name:String(row.FILE_NAME),key:checked.original,
      url:scope==='public'?buildPublicUrlForKey(checked.original):'/api/v2/media/'+media+'/content',
      file_size:size,mime:checked.type.mimeType,...checked.metadata,thumb:checked.thumb?buildPublicUrlForKey(checked.thumb):null,
      alt:row.ALT_TEXT==null?null:String(row.ALT_TEXT),description:row.DESCRIPTION==null?null:String(row.DESCRIPTION),
      hash:checked.hash,medium:checked.medium},false);
    const asset=await readyAsset(db,owner,media);
    commitAttempted=true;
    await db.commit();
    // 事务已提交，尽力删除 S3 staging 暂存对象；清理失败仅记告警等待后台回收，不影响成功响应。
    try {
      storeBinding(store);
      const res=await requestS3('DELETE',keys.staging);
      res.resume();
      if(res.statusCode!==204 && res.statusCode!==404) throw new Error();
    } catch { console.warn('multipart staging cleanup pending',{id}); }
    return asset;
  } catch(err) {
    // commit 阶段抛错说明提交结果不确定，禁止盲目回滚或覆盖状态，返回 503 留待后续对账。
    if(commitAttempted) {console.warn('multipart commit requires reconciliation',{id,epoch}); return unavailable();}
    await db.rollback();
    // A takeover inherits the bound receipt even after session expiry. Leave
    // it verifying and make the same receipt eligible for another CAS claim.
    if (recovering && err instanceof InventoryConflict) {
      await v2Execute(db,`UPDATE n_media_upload_sessions SET lease_until=${utc}
        WHERE ${fence} AND lease_until>${utc}`,gate);
      return v2Conflict();
    }
    // 首次提交阶段若媒体格式非法则终态置为 rejected（400）；若分片清单与远端不符则退回 open 允许重新提交（409）。
    if(err instanceof InvalidMedia || err instanceof InventoryConflict) {
      const next=err instanceof InvalidMedia?'rejected':'open';
      const changed=await v2Execute(db,`UPDATE n_media_upload_sessions SET state=:next,receipt_sha256=NULL,lease_until=NULL
        WHERE ${fence} AND lease_until>${utc}`,{...gate,next});
      if(changed!==1 || next==='open') return v2Conflict();
      return v2BadRequest();
    }
    // Keep verifying + fingerprint; a later epoch must reconcile the same immutable identities.
    throw err;
  } finally { if(dir) await rm(dir,{recursive:true,force:true}).catch(()=>console.warn('multipart temp cleanup pending',{id})); }
}
