import type { IncomingMessage } from 'node:http';
import { requestS3, configuration, presignPart, s3Unavailable } from './providers/s3-request';

export const PART_BYTES = 8 * 1024 * 1024;
export const uuid4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export type Scope = 'public' | 'chat' | 'post';

export function storeBinding(stored?:string) {
  const value = process.env.STORAGE_S3_STORE_ID;
  if (!value || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(value) || (stored !== undefined && stored !== value) ||
      process.env.STORAGE_TYPE !== 's3') throw s3Unavailable();
  return value;
}
export function uploadKeys(owner:number, media:number, id:string, scope:Scope) {
  if (![owner,media].every(v=>Number.isSafeInteger(v) && v>0) || !uuid4.test(id) ||
      !['public','chat','post'].includes(scope)) throw s3Unavailable();
  const suffix = 'b13/v1/'+owner+'/'+media+'/'+id;
  const prefix = (scope==='public'?'posts':'private/'+scope)+'/'+suffix+'/';
  return {staging:'temp/'+suffix+'/source',original:prefix+'original',prefix};
}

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
export async function startUpload(key:string) {
  const res=await requestS3('POST',key,{params:{uploads:''},headers:{'content-type':'application/octet-stream'}});
  const xml=await boundedXml(res);
  if (res.statusCode!==200 || !/^<InitiateMultipartUploadResult(?:\s[^>]*)?>/.test(xml)
      || !xml.endsWith('</InitiateMultipartUploadResult>') || element(xml,'Key')!==key) throw s3Unavailable();
  const id=element(xml,'UploadId');
  if (!id || Buffer.byteLength(id)>2048 || /[\x00-\x1f]/.test(id)) throw s3Unavailable();
  return id;
}
export async function abortUpload(key:string,uploadId:string) {
  const res=await requestS3('DELETE',key,{params:{uploadId}});
  res.resume();
  if (res.statusCode!==204 && res.statusCode!==404) throw s3Unavailable();
}
