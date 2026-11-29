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

interface Session {
  store:string; owner:number; media:number; id:string; scope:Scope; expected:string; size:number; staging:string;
}
type Role='original'|'thumb'|'medium';
function provenance(s:Session,role:Role,hash:string) {
  return {'x-amz-meta-b13-upload-id':s.id,'x-amz-meta-b13-source-sha256':s.expected,'x-amz-meta-b13-role':role,
    'x-amz-meta-b13-object-sha256':hash,...(role==='original'?{}:{'x-amz-meta-b13-transform':'jpeg-v1'})};
}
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

export async function verifiedObjects(s:Session,dir:string,recovery:boolean,checkEpoch:()=>Promise<void>) {
  const keys=uploadKeys(s.owner,s.media,s.id,s.scope);
  if(keys.staging!==s.staging) throw s3Unavailable();
  const source=join(dir,'source');
  let actual=await download(s,keys.staging,source,s.size);
  const fromFinal=!actual;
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
  if(['zip','docx','xlsx','pptx','odt','ods','odp'].includes(detected.ext)) await verifyZip(source,detected.ext);
  const metadata=await readManagedMediaMetadata(source,type.mediaType,type.mimeType);
  const preview=s.scope==='public' && ['image/png','image/jpeg'].includes(type.mimeType)
    ? await renderPreviews(source,dir).catch(()=>null) : null;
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
