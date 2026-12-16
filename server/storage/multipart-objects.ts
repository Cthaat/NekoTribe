// S3 分片上传对象验真、元数据提取、预览渲染与防覆写发布模块（B13 v1 协议）：
// 从暂存区（或恢复模式下的最终原图键）流式回读校验长度/SHA-256、魔数白名单及 ZIP 结构，
// 再附带溯源自定义元数据与 If-None-Match 幂等写入最终原图及公开预览变体。
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileTypeFromFile } from 'file-type';
import sharp from 'sharp';
import { selectMediaFileType, readManagedMediaMetadata } from './index';
import { verifyZip, InvalidMedia } from './multipart-zip';
import { requestS3, s3Unavailable } from './providers/s3-request';
import { storeBinding, uploadKeys, type Scope } from './multipart-s3';
import { renderPreviews } from './media-previews';

// 分片上传会话核心上下文：包含存储实例 ID、归属关系、预期 SHA-256/总字节数及暂存键。
interface Session {
  store:string; owner:number; media:number; id:string; scope:Scope; expected:string; size:number; staging:string;
}
// B13 协议下托管对象角色：原始文件或派生缩略图/中等图。
type Role='original'|'thumb'|'medium';
// 生成写入 S3 的 B13 溯源自定义元数据头，用于在读取、恢复及并发 412 幂等校验时证明对象归属与完整性。
function provenance(s:Session,role:Role,hash:string) {
  return {'x-amz-meta-b13-upload-id':s.id,'x-amz-meta-b13-source-sha256':s.expected,'x-amz-meta-b13-role':role,
    'x-amz-meta-b13-object-sha256':hash,...(role==='original'?{}:{'x-amz-meta-b13-transform':'jpeg-v1'})};
}
// 从 S3 流式下载对象到 0600 独占临时文件并同步计算 SHA-256 与字节数：
// 404 返回 null；超过 max 上限时暂存对象抛 InvalidMedia、已发布角色对象抛 s3Unavailable；
// 指定 role 时同时校验响应中的全部 B13 溯源元数据与实际计算摘要严格一致。
async function download(s:Session,key:string,file:string,max:number,role?:Role) {
  storeBinding(s.store);
  const res=await requestS3('GET',key);
  if(res.statusCode===404) {res.destroy(); return null;}
  if(res.statusCode!==200) {res.destroy(); throw s3Unavailable();}
  const hash=createHash('sha256');
  let length=0;
  await pipeline(res,new Transform({ transform(chunk:Buffer,_,done) {
    length+=chunk.length;
    if(length>max) return done(role? s3Unavailable():new InvalidMedia());
    hash.update(chunk); done(null,chunk);
  }}),createWriteStream(file,{flags:'wx',mode:0o600}));
  const digest=hash.digest('hex');
  if(role && Object.entries(provenance(s,role,digest)).some(([k,v])=>res.headers[k]!==v)) throw s3Unavailable();
  return {length,digest,mime:res.headers['content-type']};
}

// 携带 B13 溯源头与 If-None-Match: * 防覆写条件将本地文件 PUT 至 S3：
// 若遭遇 412（对象已由先前尝试或并发恢复写入），则回读现存对象核验溯源元数据、MIME 魔数
// 及内容摘要（原图）或 JPEG 像素尺寸（预览图），确认等价后幂等放行。
async function signedWrite(s:Session,key:string,role:Role,file:string,expectedMime:string,dir:string) {
  const hash=createHash('sha256');
  for await(const bytes of createReadStream(file)) hash.update(bytes);
  const digest=hash.digest('hex'),size=(await stat(file)).size;
  storeBinding(s.store);
  const put=await requestS3('PUT',key,{body:createReadStream(file),digest,headers:{...provenance(s,role,digest),
    'content-type':expectedMime,'content-length':String(size),'if-none-match':'*',
    ...(s.scope==='public'?{}:{'cache-control':'private, no-store'})}});
  const status=put.statusCode;
  put.resume();
  if(status===200) return;
  if(status!==412) throw s3Unavailable();
  // 412 冲突恢复分支：回读已有对象（预览图设 16MB 上限）并验证归属与内容等价性。
  const saved=join(dir,randomUUID());
  const actual=await download(s,key,saved,role==='original'?s.size:16*1024*1024,role);
  if(!actual || actual.mime!==expectedMime || (await fileTypeFromFile(saved))?.mime!==expectedMime) throw s3Unavailable();
  if(role==='original') {
    if(actual.digest!==s.expected || actual.length!==s.size) throw s3Unavailable();
  } else {
    const [before,after]=await Promise.all([sharp(file).metadata(),sharp(saved).metadata()]);
    if(after.format!=='jpeg' || before.width!==after.width || before.height!==after.height) throw s3Unavailable();
  }
}

// 完成分片对象从暂存区到最终发布区的全链路校验与写入：
// 1. 拉取暂存源对象（恢复模式下暂存缺失则回退读取最终原图并验证溯源头）；
// 2. 核验长度/SHA-256、文件头魔数、MIME 白名单及 ZIP/OOXML/ODF 归档结构；
// 3. 提取元数据，对公开 PNG/JPEG 渲染预览变体；
// 4. 在写入原图及预览图前调用 checkEpoch 确认租约仍有效，防止并发脑裂发布。
export async function verifiedObjects(s:Session,dir:string,recovery:boolean,checkEpoch:()=>Promise<void>) {
  const keys=uploadKeys(s.owner,s.media,s.id,s.scope);
  if(keys.staging!==s.staging) throw s3Unavailable();
  const source=join(dir,'source');
  let actual=await download(s,keys.staging,source,s.size);
  const fromFinal=!actual;
  // 若恢复流程发现暂存对象已被清理，则尝试回读已发布的最终 original 对象继续补齐变体或状态。
  if(!actual && recovery) actual=await download(s,keys.original,source,s.size,'original');
  if(!actual) throw s3Unavailable();
  if(actual.length!==s.size || actual.digest!==s.expected) throw fromFinal?s3Unavailable():new InvalidMedia();
  let detected;
  try { detected=await fileTypeFromFile(source); }
  catch(err) { if(err instanceof Error && ('code' in err) && err.code!=='ERR_OUT_OF_RANGE') throw err; throw new InvalidMedia(); }
  if(!detected) throw fromFinal?s3Unavailable():new InvalidMedia();
  const type=selectMediaFileType('',null,detected);
  if(!type.supported) throw fromFinal?s3Unavailable():new InvalidMedia();
  if(fromFinal && actual.mime!==type.mimeType) throw s3Unavailable();
  // ZIP 及基于 ZIP 封装的办公文档必须通过免解压结构校验，防畸形容器与多义文件。
  if(['zip','docx','xlsx','pptx','odt','ods','odp'].includes(detected.ext)) await verifyZip(source,detected.ext);
  const metadata=await readManagedMediaMetadata(source,type.mediaType,type.mimeType);
  const preview=s.scope==='public' && ['image/png','image/jpeg'].includes(type.mimeType)
    ? await renderPreviews(source,dir) : null;
  // 落盘前校验租约纪元，确保当前处理者仍持有该上传会话的写权限。
  await checkEpoch();
  await signedWrite(s,keys.original,'original',source,type.mimeType,dir);
  if(preview) {
    await checkEpoch();
    await signedWrite(s,keys.prefix+'thumb.jpg','thumb',preview.thumb,'image/jpeg',dir);
    await signedWrite(s,keys.prefix+'medium.jpg','medium',preview.medium,'image/jpeg',dir);
  }
  return {type,metadata,original:keys.original,thumb:preview?keys.prefix+'thumb.jpg':null,
    medium:preview?keys.prefix+'medium.jpg':null,hash:preview?.blurhash??null};
}
