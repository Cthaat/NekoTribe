// S3 兼容对象存储 StorageProvider 实现：基于 SigV4 直连 S3 提供防覆写上传（If-None-Match: *）、
// 公开与私密对象读取、HTTP Range 校验与 416 Content-Range 补齐、B13 分片原图元信息复核及幂等删除。
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, unlink, type FileHandle } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { inferMimeType, StorageHttpError } from '../http';
import { isPrivateStorageKey, normalizeLocalStorageKey } from '../local-path';
import type {
  StorageCapabilities, StorageConfig, StorageProvider, StorageReadRequest,
  StorageReadResult, StorageSaveInput, StorageVisibility, StoredObject
} from '../types';
import { requestS3, s3Unavailable } from './s3-request';
import { multipartPublicKey } from '../variant-keys';

// 校验并限定公开托管对象键必须位于 posts/ 或 avatars/ 命名空间下，其余路径统一按 404 拒绝。
export function managedKey(raw: string): string {
  const key = normalizeLocalStorageKey(raw);
  if (!key.startsWith('posts/') && !key.startsWith('avatars/')) throw new StorageHttpError(404,'文件不存在');
  return key;
}

// 排空无需消费的 HTTP 响应流并静默吸收流错误，保证底层连接及时回收到连接池。
function discardResponse(response: Awaited<ReturnType<typeof requestS3>>) {
  response.on('error',()=>{});
  response.resume();
}

// 基于已打开的 FileHandle 以 64KB 分块顺序读取精确 size 字节，供 SHA-256 预计算与流式 PUT 复用同一句柄防 TOCTOU。
async function* fileChunks(file: FileHandle, size: number) {
  let offset = 0;
  while (offset < size) {
    const buffer = Buffer.allocUnsafe(Math.min(65536,size-offset));
    const {bytesRead} = await file.read(buffer,0,buffer.length,offset);
    if (!bytesRead) throw new StorageHttpError(400,'上传文件不可用');
    offset += bytesRead;
    yield buffer.subarray(0,bytesRead);
  }
}

// 导出单文件上传辅助（供迁移/批处理脚本将受管公开键直接 PUT 至 S3）。
export async function putS3File(file: FileHandle, raw: string, contentType: string) {
  return putObject(file, managedKey(raw), contentType);
}

// 对已打开文件先遍历计算整文件 SHA-256 摘要，再携带 If-None-Match: * 防覆写头流式 PUT 到 S3；
// 私密作用域对象自动附加 Cache-Control: private, no-store 防止中间代理缓存。
async function putObject(file: FileHandle, key: string, contentType: string) {
  const stat = await file.stat();
  if (!stat.isFile() || stat.size < 1) throw new StorageHttpError(400,'上传文件不可用');
  const hash = createHash('sha256');
  for await (const chunk of fileChunks(file,stat.size)) hash.update(chunk);
  const digest = hash.digest('hex');
  const body = Readable.from(fileChunks(file,stat.size),{objectMode:false});
  try {
    const response = await requestS3('PUT',key,{digest,body,headers:{
      'content-type':contentType,'content-length':String(stat.size),'if-none-match':'*',
      ...(isPrivateStorageKey(key) ? {'cache-control':'private, no-store'} : {})
    }});
    discardResponse(response);
    return {status:response.statusCode,size:stat.size,digest};
  } finally {
    body.destroy();
  }
}

// 基于 S3 兼容协议实现的 StorageProvider。
export class S3StorageProvider implements StorageProvider {
  readonly type = 's3' as const;
  readonly capabilities: StorageCapabilities = {multipartUpload:false,cdn:true,privateObjects:true};

  constructor(private readonly config: StorageConfig) {}

  // 以 O_RDONLY | O_NOFOLLOW 打开本地临时文件并独占上传到 S3（仅 200 视作成功），随后尽力清理本地临时文件。
  async saveFromPath(input: StorageSaveInput): Promise<StoredObject> {
    const visibility = input.visibility ?? 'public';
    const key = normalizeLocalStorageKey(input.key);
    if (visibility === 'private' && !isPrivateStorageKey(key)) {
      throw new StorageHttpError(400, '非法存储路径');
    }
    const url = visibility === 'private' ? '' : this.getPublicUrl(key);
    const file = await open(input.sourcePath,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let size: number;
    try {
      const stored = await putObject(file,key,input.contentType);
      if (stored.status !== 200) throw s3Unavailable();
      size = stored.size;
    } finally { await file.close(); }
    await unlink(input.sourcePath).catch((error: NodeJS.ErrnoException)=>{
      if (error.code !== 'ENOENT') console.warn('media upload temporary cleanup unavailable');
    });
    return {key,url,contentType:input.contentType,size,visibility};
  }

  // 幂等删除 S3 中的私密键或受管公开键（204 与 404 均视为成功，其余状态抛出 503）。
  async deleteObject(raw: string): Promise<void> {
    const key = normalizeLocalStorageKey(raw);
    const response = await requestS3('DELETE',isPrivateStorageKey(key) ? key : managedKey(key));
    discardResponse(response);
    if (response.statusCode !== 204 && response.statusCode !== 404) throw s3Unavailable();
  }

  // 为公开对象拼接对外访问 URL（优先使用 cdnBaseUrl，其次 publicBaseUrl，缺省返回相对路径）。
  getPublicUrl(raw: string, visibility: StorageVisibility = 'public'): string {
    if (visibility !== 'public') throw new StorageHttpError(404,'文件不存在');
    const relativePath = `${this.config.publicBasePath}/${managedKey(raw)}`;
    const baseUrl = this.config.cdnBaseUrl || this.config.publicBaseUrl;
    return baseUrl ? new URL(relativePath,`${baseUrl}/`).toString() : relativePath;
  }

  // 读取受管公开对象。
  async readObject(raw: string, request: StorageReadRequest): Promise<StorageReadResult> {
    return this.readFile(managedKey(raw), request);
  }

  // 读取私密作用域对象（仅限 private/chat/ 与 private/post/）。
  async readPrivateObject(raw: string, request: StorageReadRequest): Promise<StorageReadResult> {
    const key = normalizeLocalStorageKey(raw);
    if (!isPrivateStorageKey(key)) {
      throw new StorageHttpError(404, '文件不存在');
    }
    return this.readFile(key, request);
  }

  // 构造带合法 Content-Range: bytes */<length> 头的 416 错误；若上游未返回有效总长，补发 HEAD 探测对象大小。
  private async unsatisfiedRange(key: string, contentRange?: string): Promise<StorageHttpError> {
    if (!contentRange || !/^bytes \*\/\d+$/.test(contentRange)) {
      const metadata = await requestS3('HEAD', key);
      const length = metadata.headers['content-length'];
      metadata.destroy();
      if (metadata.statusCode === 404) return new StorageHttpError(404, '文件不存在');
      if (metadata.statusCode !== 200 || typeof length !== 'string' || !/^\d+$/.test(length)) {
        return s3Unavailable();
      }
      contentRange = `bytes */${length}`;
    }
    return new StorageHttpError(416, 'Requested range not satisfiable', { 'Content-Range': contentRange });
  }

  // 透传读取 S3 对象（支持 HEAD 与单段 Range）：校验上游状态码与 Content-Range 合法性，
  // 对无扩展名的 B13 公开原图键强制校验上游 MIME 与 x-amz-meta-b13-role 溯源头后再透传流。
  private async readFile(key: string, request: StorageReadRequest): Promise<StorageReadResult> {
    const value = request.headOnly ? undefined : request.rangeHeader?.trim();
    const range = value ? /^bytes=(\d{0,16})-(\d{0,16})$/i.exec(value) : null;
    if (value && (!range || (!range[1] && !range[2]))) throw await this.unsatisfiedRange(key);
    const response = await requestS3(request.headOnly ? 'HEAD' : 'GET',key,{headers:range ? {range:`bytes=${range[1]}-${range[2]}`} : {}});
    const headers: Record<string,string> = {
      'Accept-Ranges':'bytes','Cache-Control':'public, max-age=31536000, immutable',
      'Content-Type':inferMimeType(key),'X-Content-Type-Options':'nosniff'
    };
    const contentRange = response.headers['content-range'];
    if (typeof contentRange === 'string' && /^bytes \d+-\d+\/\d+$/.test(contentRange)) headers['Content-Range'] = contentRange;
    if (response.statusCode !== (range ? 206 : 200) || (range && !/^bytes \d+-\d+\/\d+$/.test(headers['Content-Range'] ?? ''))) {
      response.destroy();
      if (response.statusCode === 404) throw new StorageHttpError(404,'文件不存在');
      if (range && response.statusCode === 416) throw await this.unsatisfiedRange(key, contentRange);
      throw s3Unavailable();
    }
    // B13 分片公开原图键固定以 /original 结尾不含扩展名，必须采信经校验的 S3 Content-Type 与 b13-role 元数据。
    if (multipartPublicKey(key) && key.endsWith('/original')) {
      const mime=response.headers['content-type'];
      if (!mime || !/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime) ||
          response.headers['x-amz-meta-b13-role']!=='original') {
        response.destroy(); throw s3Unavailable();
      }
      headers['Content-Type']=mime;
    }
    for (const [source,target] of [['content-length','Content-Length'],['etag','ETag'],['last-modified','Last-Modified']] as const) {
      const value = response.headers[source];
      if (typeof value === 'string') headers[target] = value;
    }
    return {statusCode:response.statusCode,headers,stream:response};
  }
}
