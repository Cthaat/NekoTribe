import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { boundedXml, element, PART_BYTES } from './multipart-s3';
import { requestS3, s3Unavailable } from './providers/s3-request';

export interface Part {part_number:number; etag:string}
export class InventoryConflict extends Error {}
export async function assemble(key:string,uploadId:string,size:number,parts:Part[],recover:boolean) {
  const res=await requestS3('GET',key,{params:{uploadId}});
  const list=await boundedXml(res);
  // Recovery independently verifies a staged or final object. NoSuchUpload alone proves nothing.
  if (recover && res.statusCode===404 && element(list,'Code')==='NoSuchUpload') return;
  if(res.statusCode!==200 || !/^<ListPartsResult(?:\s[^>]*)?>/.test(list) || !list.endsWith('</ListPartsResult>') ||
    element(list,'UploadId')!==uploadId || element(list,'Key')!==key) throw s3Unavailable();
  const entries=[...list.matchAll(/<Part>([\s\S]*?)<\/Part>/g)];
  if(element(list,'IsTruncated')!=='false' || entries.length!==parts.length) throw new InventoryConflict();
  for(const [i,{etag}] of parts.entries()) {
    const part=entries[i]![1]!;
    if(element(part,'PartNumber')!==String(i+1) || element(part,'ETag')!==etag ||
      element(part,'Size')!==String(Math.min(PART_BYTES,size-i*PART_BYTES))) throw new InventoryConflict();
  }
  const escape=(s:string)=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const payload=Buffer.from('<CompleteMultipartUpload>'+parts.map(p=>'<Part><PartNumber>'+p.part_number+
    '</PartNumber><ETag>'+escape(p.etag)+'</ETag></Part>').join('')+'</CompleteMultipartUpload>');
  const result=await requestS3('POST',key,{params:{uploadId},body:Readable.from([payload]),
    digest:createHash('sha256').update(payload).digest('hex'),headers:{'content-type':'application/xml','content-length':String(payload.length)}});
  const xml=await boundedXml(result);
  if (/^<Error(?:\s|>)/.test(xml) && ['InvalidPart','InvalidPartOrder','EntityTooSmall'].includes(element(xml,'Code'))) throw new InventoryConflict();
  if(result.statusCode!==200 || !/^<CompleteMultipartUploadResult(?:\s[^>]*)?>/.test(xml) ||
    !xml.endsWith('</CompleteMultipartUploadResult>') || element(xml,'Key')!==key || !element(xml,'ETag')) throw s3Unavailable();
}
