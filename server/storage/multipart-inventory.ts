// S3 分片上传清单核验与合并（CompleteMultipartUpload）模块：
// 先通过 ListParts 逐片比对已上传分片的编号、ETag 与精确字节数，一致后再提交合并请求，
// 供分片完成接口与后台恢复任务调用。
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { boundedXml, element, PART_BYTES } from './multipart-s3';
import { requestS3, s3Unavailable } from './providers/s3-request';

// 单个分片记录：1 基分片序号及 S3 返回的 ETag。
export interface Part {part_number:number; etag:string}
// 分片清单冲突错误：表示客户端提交的分片集合与 S3 实际已传分片不匹配或违反 S3 合并约束。
export class InventoryConflict extends Error {}
// 核验远端 ListParts 清单并执行 S3 CompleteMultipartUpload：
// recover=true 且远端返回 NoSuchUpload 时直接放行，交由后续步骤独立校验暂存/最终对象。
export async function assemble(key:string,uploadId:string,size:number,parts:Part[],recover:boolean) {
  const res=await requestS3('GET',key,{params:{uploadId}});
  const list=await boundedXml(res);
  // Recovery independently verifies a staged or final object. NoSuchUpload alone proves nothing.
  // 恢复流程下若分片会话已被合并消失，此处不直接判错，留待后续下载验真阶段确认对象落盘状态。
  if (recover && res.statusCode===404 && element(list,'Code')==='NoSuchUpload') return;
  if(res.statusCode!==200 || !/^<ListPartsResult(?:\s[^>]*)?>/.test(list) || !list.endsWith('</ListPartsResult>') ||
    element(list,'UploadId')!==uploadId || element(list,'Key')!==key) throw s3Unavailable();
  const entries=[...list.matchAll(/<Part>([\s\S]*?)<\/Part>/g)];
  // 要求分片列表未被截断且条目数与预期完全一致，防止遗漏或多余分片混入合并。
  if(element(list,'IsTruncated')!=='false' || entries.length!==parts.length) throw new InventoryConflict();
  for(const [i,{etag}] of parts.entries()) {
    const part=entries[i]![1]!;
    // 严格校验连续分片号、ETag 及每片精确大小（非末片等于 PART_BYTES，末片等于剩余字节）。
    if(element(part,'PartNumber')!==String(i+1) || element(part,'ETag')!==etag ||
      element(part,'Size')!==String(Math.min(PART_BYTES,size-i*PART_BYTES))) throw new InventoryConflict();
  }
  // 构造 CompleteMultipartUpload XML 请求体（转义 ETag 引号等特殊字符）并计算 SHA-256 签名摘要。
  const escape=(s:string)=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const payload=Buffer.from('<CompleteMultipartUpload>'+parts.map(p=>'<Part><PartNumber>'+p.part_number+
    '</PartNumber><ETag>'+escape(p.etag)+'</ETag></Part>').join('')+'</CompleteMultipartUpload>');
  const result=await requestS3('POST',key,{params:{uploadId},body:Readable.from([payload]),
    digest:createHash('sha256').update(payload).digest('hex'),headers:{'content-type':'application/xml','content-length':String(payload.length)}});
  const xml=await boundedXml(result);
  // 区分 S3 分片冲突错误码与不可用异常，确保客户端冲突可被精准反馈。
  if (/^<Error(?:\s|>)/.test(xml) && ['InvalidPart','InvalidPartOrder','EntityTooSmall'].includes(element(xml,'Code'))) throw new InventoryConflict();
  if(result.statusCode!==200 || !/^<CompleteMultipartUploadResult(?:\s[^>]*)?>/.test(xml) ||
    !xml.endsWith('</CompleteMultipartUploadResult>') || element(xml,'Key')!==key || !element(xml,'ETag')) throw s3Unavailable();
}
