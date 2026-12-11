import type oracledb from 'oracledb';
import { StorageHttpError } from '../../storage/http';
import { managedPublicUrlToStorageKey } from '../../storage';
import { storeBinding, uploadKeys, uuid4, type Scope } from '../../storage/multipart-s3';
import { v2One } from '../../utils/v2';

// Published keys have no file extension. Bind the served MIME and logical store
// to the committed asset; quarantined and orphaned finals have no readable row.
export async function publishedType(db:oracledb.Connection,key:string,authorized?:{mediaId:number;scope:'chat'|'post'}) {
  const match=/^(posts|private\/(?:chat|post))\/b13\/v1\/([1-9][0-9]*)\/([1-9][0-9]*)\/([a-f0-9-]{36})\/(original|thumb\.jpg|medium\.jpg)$/.exec(key);
  const missing=()=>new StorageHttpError(404,'文件不存在');
  if(!match || !uuid4.test(match[4]!) || !Number.isSafeInteger(Number(match[2])) || !Number.isSafeInteger(Number(match[3]))) throw missing();
  if (authorized && (Number(match[3]) !== authorized.mediaId || match[1] !== 'private/'+authorized.scope || match[5] !== 'original')) {
    throw new StorageHttpError(503,'媒体存储暂不可用');
  }
  const row=await v2One(db,`SELECT s.store_id,s.staging_key,s.access_scope,a.storage_key,a.mime_type,
    a.medium_storage_key,a.thumbnail_url FROM n_media_upload_sessions s JOIN n_media_assets a
    ON a.media_id=s.media_id AND a.owner_user_id=s.owner_id WHERE s.owner_id=:owner AND s.media_id=:media AND
    s.upload_id=:id AND s.state='complete' AND a.status='ready'
    ${authorized ? 'AND a.access_scope=:scope AND s.access_scope=a.access_scope' : ''}`,
    {owner:Number(match[2]),media:authorized?.mediaId ?? Number(match[3]),id:match[4]!,...(authorized ? {scope:authorized.scope} : {})});
  if(!row) throw missing();
  const keys=uploadKeys(Number(match[2]),Number(match[3]),match[4]!,String(row.ACCESS_SCOPE) as Scope);
  if(keys.original!==row.STORAGE_KEY || keys.staging!==row.STAGING_KEY) throw new StorageHttpError(503,'媒体存储暂不可用');
  storeBinding(String(row.STORE_ID));
  if(key===keys.original) return String(row.MIME_TYPE);
  if(row.ACCESS_SCOPE==='public' && key.startsWith(keys.prefix) &&
    (key===row.MEDIUM_STORAGE_KEY || (row.THUMBNAIL_URL && managedPublicUrlToStorageKey(String(row.THUMBNAIL_URL))===key))) return 'image/jpeg';
  throw missing();
}
