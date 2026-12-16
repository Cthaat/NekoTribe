// S3 分片上传协议辅助模块（B13 v1）：定义分片固定大小与作用域、校验 S3 存储实例绑定、
// 生成暂存/最终对象键、提供防 XXE/限流的 XML 解析器，以及预签名计划、发起与中止分片上传操作。
import type { IncomingMessage } from 'node:http';
import { requestS3, configuration, presignPart, s3Unavailable } from './providers/s3-request';

// 分片固定大小（8MB，满足 S3 最小 5MB 分片要求）及 UUIDv4 格式校验正则。
export const PART_BYTES = 8 * 1024 * 1024;
export const uuid4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export type Scope = 'public' | 'chat' | 'post';

// 校验当前部署处于 S3 模式且 STORAGE_S3_STORE_ID 格式合法并与会话记录（stored）匹配，防止跨实例误操作。
export function storeBinding(stored?:string) {
  const value = process.env.STORAGE_S3_STORE_ID;
  if (!value || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(value) || (stored !== undefined && stored !== value) ||
      process.env.STORAGE_TYPE !== 's3') throw s3Unavailable();
  return value;
}
// 根据归属用户、媒体 ID、UUIDv4 会话标识与作用域派生 B13 v1 暂存键、最终原图键及变体目录前缀。
export function uploadKeys(owner:number, media:number, id:string, scope:Scope) {
  if (![owner,media].every(v=>Number.isSafeInteger(v) && v>0) || !uuid4.test(id) ||
      !['public','chat','post'].includes(scope)) throw s3Unavailable();
  const suffix = 'b13/v1/'+owner+'/'+media+'/'+id;
  const prefix = (scope==='public'?'posts':'private/'+scope)+'/'+suffix+'/';
  return {staging:'temp/'+suffix+'/source',original:prefix+'original',prefix};
}

// 受限读取 S3 XML 响应（上限 256KB 防内存放大），去除可选 XML 声明并拒绝 DTD/处理指令（防 XXE）。
export async function boundedXml(res:IncomingMessage) {
  const chunks:Buffer[] = [];
  let size=0;
  for await (const bytes of res) {
    size += bytes.length;
    if (size>256*1024) {res.destroy(); throw s3Unavailable();}
    chunks.push(Buffer.from(bytes));
  }
  const xml = Buffer.concat(chunks).toString('utf8').trim().replace(/^<\?xml[^?]*\?>\s*/, '');
  if (/<!|<\?/.test(xml)) throw s3Unavailable();
  return xml;
}
// 提取 XML 中唯一出现的指定叶子元素文本，并对标准命名实体及合法 XML 1.0 Unicode 字符引用解码；
// 缺失、重复标签或含非法实体/代理区码点时统一抛出 s3Unavailable。
export function element(xml:string,name:string) {
  const matches = [...xml.matchAll(new RegExp('<'+name+'>([^<]*)</'+name+'>','g'))];
  if (matches.length !== 1) throw s3Unavailable();
  const data = matches[0]![1]!;
  const entities:Record<string,string> = {amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"};
  return data.replace(/&(?:(amp|lt|gt|quot|apos|#[0-9]+|#x[0-9a-fA-F]+);)?/g, (_, tag?: string) => {
    if (!tag) throw s3Unavailable();
    if (tag[0] !== '#') return entities[tag]!;
    const code = tag.startsWith('#x') ? Number.parseInt(tag.slice(2),16) : Number(tag.slice(1));
    if (!(code === 9 || code === 10 || code === 13 || (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd) || (code >= 0x10000 && code <= 0x10ffff))) throw s3Unavailable();
    return String.fromCodePoint(code);
  });
}
// 为客户端生成全部分片的 SigV4 预签名上传计划：
// 有效期取 900 秒与 STS 凭据剩余寿命（STORAGE_S3_CREDENTIAL_EXPIRES_AT）的较小值；
// 使用临时 sessionToken 时必须显式配置过期时间，避免签发超过凭据寿命的无效 URL。
export function signedPlan(key:string,size:number,upload:string,millis=Date.now()) {
  const config=configuration();
  const now=Math.floor(millis/1000);
  const lifetime=process.env.STORAGE_S3_CREDENTIAL_EXPIRES_AT;
  const deadline = lifetime ? Math.floor(Date.parse(lifetime)/1000) : Infinity;
  const ttl=Math.min(900,deadline-now);
  if (!Number.isInteger(ttl) || ttl<=0 || (config.sessionToken && !lifetime)) throw s3Unavailable();
  const date=new Date(now*1000).toISOString().replace(/[:-]|\.\d{3}/g,'');
  return {expires_at:new Date((now+ttl)*1000).toISOString(),part_size:PART_BYTES,
    parts:Array.from({length:Math.ceil(size/PART_BYTES)},(_,i)=>({part_number:i+1,
      url:presignPart(config,key,upload,i+1,Math.min(PART_BYTES,size-i*PART_BYTES),date,ttl)}))};
}
// 向 S3 发起 InitiateMultipartUpload（POST ?uploads），校验响应根标签、Key 与 UploadId 合法性后返回 UploadId。
export async function startUpload(key:string) {
  const res=await requestS3('POST',key,{params:{uploads:''},headers:{'content-type':'application/octet-stream'}});
  const xml=await boundedXml(res);
  if (res.statusCode!==200 || !/^<InitiateMultipartUploadResult(?:\s[^>]*)?>/.test(xml)
      || !xml.endsWith('</InitiateMultipartUploadResult>') || element(xml,'Key')!==key) throw s3Unavailable();
  const id=element(xml,'UploadId');
  if (!id || Buffer.byteLength(id)>2048 || /[\x00-\x1f]/.test(id)) throw s3Unavailable();
  return id;
}
// 中止 S3 分片上传会话（AbortMultipartUpload）；204 成功与 404 已不存在均按幂等成功处理。
export async function abortUpload(key:string,uploadId:string) {
  const res=await requestS3('DELETE',key,{params:{uploadId}});
  res.resume();
  if (res.statusCode!==204 && res.statusCode!==404) throw s3Unavailable();
}
