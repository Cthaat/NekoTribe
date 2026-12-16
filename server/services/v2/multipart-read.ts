// 分片上传已发布对象的读取校验与 MIME 类型解析服务：
// 上游由媒体下载/内容代理路由调用，确保仅允许访问已完整提交且处于 ready 状态的合法对象，隔离未提交或孤儿文件，并同步绑定逻辑存储源。
import type oracledb from 'oracledb';
import { StorageHttpError } from '../../storage/http';
import { managedPublicUrlToStorageKey } from '../../storage';
import { storeBinding, uploadKeys, uuid4, type Scope } from '../../storage/multipart-s3';
import { v2One } from '../../utils/v2';

// Published keys have no file extension. Bind the served MIME and logical store
// to the committed asset; quarantined and orphaned finals have no readable row.
// 解析分片发布对象的存储键并验证其归属、访问作用域及提交状态，返回对外响应的 MIME 类型。
export async function publishedType(db:oracledb.Connection,key:string,authorized?:{mediaId:number;scope:'chat'|'post'}) {
  // 严格匹配 b13/v1 分片发布路径格式，提取作用域前缀、ownerId、mediaId、uploadId 与变体文件名。
  const match=/^(posts|private\/(?:chat|post))\/b13\/v1\/([1-9][0-9]*)\/([1-9][0-9]*)\/([a-f0-9-]{36})\/(original|thumb\.jpg|medium\.jpg)$/.exec(key);
  const missing=()=>new StorageHttpError(404,'文件不存在');
  if(!match || !uuid4.test(match[4]!) || !Number.isSafeInteger(Number(match[2])) || !Number.isSafeInteger(Number(match[3]))) throw missing();
  // 受保护私有媒体仅允许读取已鉴权的 mediaId 对应作用域下的 original 原件，路径与授权不符时按存储状态异常返回 503。
  if (authorized && (Number(match[3]) !== authorized.mediaId || match[1] !== 'private/'+authorized.scope || match[5] !== 'original')) {
    throw new StorageHttpError(503,'媒体存储暂不可用');
  }
  // 联合查询已完成的上传会话与已就绪的媒体资产，确保未通过校验的暂存/隔离对象不可被读取。
  const row=await v2One(db,`SELECT s.store_id,s.staging_key,s.access_scope,a.storage_key,a.mime_type,
    a.medium_storage_key,a.thumbnail_url FROM n_media_upload_sessions s JOIN n_media_assets a
    ON a.media_id=s.media_id AND a.owner_user_id=s.owner_id WHERE s.owner_id=:owner AND s.media_id=:media AND
    s.upload_id=:id AND s.state='complete' AND a.status='ready'
    ${authorized ? 'AND a.access_scope=:scope AND s.access_scope=a.access_scope' : ''}`,
    {owner:Number(match[2]),media:authorized?.mediaId ?? Number(match[3]),id:match[4]!,...(authorized ? {scope:authorized.scope} : {})});
  if(!row) throw missing();
  // 反算规范对象键并核对数据库记录，校验通过后切换当前请求的逻辑存储绑定。
  const keys=uploadKeys(Number(match[2]),Number(match[3]),match[4]!,String(row.ACCESS_SCOPE) as Scope);
  if(keys.original!==row.STORAGE_KEY || keys.staging!==row.STAGING_KEY) throw new StorageHttpError(503,'媒体存储暂不可用');
  storeBinding(String(row.STORE_ID));
  if(key===keys.original) return String(row.MIME_TYPE);
  // 仅公开作用域对外暴露生成的 JPEG 中图与缩略图变体，且必须精确匹配资产记录中的键。
  if(row.ACCESS_SCOPE==='public' && key.startsWith(keys.prefix) &&
    (key===row.MEDIUM_STORAGE_KEY || (row.THUMBNAIL_URL && managedPublicUrlToStorageKey(String(row.THUMBNAIL_URL))===key))) return 'image/jpeg';
  throw missing();
}
