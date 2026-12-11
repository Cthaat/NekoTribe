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

export function readParts(body:Record<string,unknown>) {
  if(Object.keys(body).length!==1 || !Array.isArray(body.parts) || !body.parts.length || body.parts.length>63) return v2BadRequest();
  return body.parts.map((item:unknown,i:number):Part=>{
    const p=object(item);
    if(Object.keys(p).length!==2 || p.part_number!==i+1 || typeof p.etag!=='string' ||
      [...p.etag].length>256 || !/^"[^"\r\n]+"$/.test(p.etag)) return v2BadRequest();
    return {part_number:i+1,etag:p.etag};
  });
}
const utc='SYS_EXTRACT_UTC(SYSTIMESTAMP)';
const fence="upload_id=:id AND owner_id=:owner AND state='verifying' AND receipt_sha256=:receipt AND lease_epoch=:epoch";
const unavailable=()=>v2Throw(503,'媒体存储暂不可用');
async function readyAsset(db:oracledb.Connection,owner:number,media:number) {
  const row=await v2One(db,"SELECT * FROM n_media_assets WHERE owner_user_id=:owner AND media_id=:media AND status='ready'",{owner,media});
  if(!row) return v2NotFound();
  return v2MapMedia(row);
}
export async function completeUpload(db:oracledb.Connection,owner:number,body:Record<string,unknown>,event:H3Event) {
  const id=getRouterParam(event,'upload_id') ?? '';
  if(!uuid4.test(id)) return v2BadRequest();
  const parts=readParts(body);
  const receipt=createHash('sha256').update(JSON.stringify(parts.map(p=>[p.part_number,p.etag]))).digest('hex');
  const row=await v2One(db,`SELECT s.*, CASE WHEN expires_at<=${utc} THEN 1 ELSE 0 END expired,
    CASE WHEN lease_until<=${utc} THEN 1 ELSE 0 END reclaim FROM n_media_upload_sessions s
    WHERE upload_id=:id AND owner_id=:owner`,{id,owner});
  if(!row || ['expired','rejected'].includes(String(row.STATE)) || (row.STATE==='open' && row.EXPIRED===1)) return v2NotFound();
  const scope=String(row.ACCESS_SCOPE) as Scope,media=Number(row.MEDIA_ID),size=Number(row.EXPECTED_SIZE);
  if(scope!=='public') await requireFeatureSchema(db,'media-access-scope');
  if(parts.length!==Math.ceil(size/PART_BYTES)) return v2BadRequest();
  if(row.STATE==='complete') {
    const ready=await readyAsset(db,owner,media);
    if(row.RECEIPT_SHA256!==receipt) return v2Conflict();
    return ready;
  }
  const recovering=row.STATE==='verifying';
  if(recovering && (row.RECEIPT_SHA256!==receipt || row.RECLAIM!==1)) return v2Conflict();
  const store=storeBinding(String(row.STORE_ID)),keys=uploadKeys(owner,media,id,scope);
  if(keys.staging!==row.STAGING_KEY || typeof row.PROVIDER_UPLOAD_ID!=='string' || !row.PROVIDER_UPLOAD_ID) return unavailable();
  const previous=Number(row.LEASE_EPOCH),epoch=previous+1;
  const gate={id,owner,receipt,epoch};
  const claimed=await v2Execute(db,`UPDATE n_media_upload_sessions SET state='verifying',receipt_sha256=:receipt,
    lease_epoch=lease_epoch+1,lease_until=${utc}+INTERVAL '5' MINUTE WHERE upload_id=:id AND owner_id=:owner
    AND lease_epoch=:previous AND ((state='open' AND expires_at>${utc}) OR
    (state='verifying' AND lease_until<=${utc} AND receipt_sha256=:receipt))`,{id,owner,receipt,previous});
  if(claimed!==1) {
    const state=await v2One(db,`SELECT state,receipt_sha256,CASE WHEN expires_at<=${utc} THEN 1 ELSE 0 END expired
      FROM n_media_upload_sessions WHERE upload_id=:id AND owner_id=:owner`,{id,owner});
    if(!state || (state.STATE==='open' && state.EXPIRED===1) || ['rejected','expired'].includes(String(state.STATE))) return v2NotFound();
    if(state.STATE==='complete' && state.RECEIPT_SHA256===receipt) return readyAsset(db,owner,media);
    return v2Conflict();
  }
  const assertEpoch=async()=>{
    if(!await v2One(db,`SELECT 1 FROM n_media_upload_sessions WHERE ${fence} AND lease_until>${utc}`,gate)) v2Conflict();
  };
  let commitAttempted=false,dir:string|undefined;
  try {
    dir=await mkdtemp(join(await ensureStorageTempDir(),'complete-'));
    storeBinding(store);
    await assemble(keys.staging,row.PROVIDER_UPLOAD_ID,size,parts,recovering);
    const checked=await verifiedObjects({store,owner,media,id,scope,size,expected:String(row.EXPECTED_SHA256),
      staging:keys.staging},dir,recovering,assertEpoch);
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
    try {
      storeBinding(store);
      const res=await requestS3('DELETE',keys.staging);
      res.resume();
      if(res.statusCode!==204 && res.statusCode!==404) throw new Error();
    } catch { console.warn('multipart staging cleanup pending',{id}); }
    return asset;
  } catch(err) {
    if(commitAttempted) {console.warn('multipart commit requires reconciliation',{id,epoch}); return unavailable();}
    await db.rollback();
    // A takeover inherits the bound receipt even after session expiry. Leave
    // it verifying and make the same receipt eligible for another CAS claim.
    if (recovering && err instanceof InventoryConflict) {
      await v2Execute(db,`UPDATE n_media_upload_sessions SET lease_until=${utc}
        WHERE ${fence} AND lease_until>${utc}`,gate);
      return v2Conflict();
    }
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
