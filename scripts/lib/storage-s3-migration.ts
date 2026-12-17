/**
 * 本地文件存储向 S3 兼容对象存储迁移的规划与执行模块。
 * 支持只读预演（apply=false 统计对象数与字节总量）和实际迁移（apply=true）：
 * 严格校验 manifest 键列表、以 O_NOFOLLOW 打开源文件防符号链接穿透、上传后 GET 回读逐块比对长度与 SHA-256，
 * 并在上传后复核源文件元数据未发生并发变更。
 */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile, realpath, stat } from 'node:fs/promises';
import { inferMimeType } from '../../server/storage/http';
import { resolveLocalStoragePath } from '../../server/storage/local-path';
import { managedKey, putS3File } from '../../server/storage/providers/s3';
import { requestS3 } from '../../server/storage/providers/s3-request';

// 清单文件最大体积上限（32MB）
const maxManifestBytes = 32*1024*1024;

/** 读取并校验迁移对象键清单 JSON：要求 1..100000 条不重复且均通过 managedKey 规范化的安全对象键。 */
async function manifestKeys(path: string): Promise<string[]> {
  const file = await stat(path);
  if (!file.isFile() || file.size > maxManifestBytes) throw Error('INVALID_MANIFEST');
  const bytes = await readFile(path);
  if (bytes.length > maxManifestBytes) throw Error('INVALID_MANIFEST');
  const raw: unknown = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  if (!Array.isArray(raw) || !raw.length || raw.length > 100000) throw Error('INVALID_MANIFEST');
  const keys = new Set<string>();
  for (const key of raw as unknown[]) {
    if (typeof key !== 'string' || !key.isWellFormed() || Buffer.byteLength(key) > 1024 || keys.has(key)) throw Error('INVALID_MANIFEST');
    if (managedKey(key) !== key) throw Error('INVALID_MANIFEST');
    keys.add(key);
  }
  return [...keys];
}

/** 回读 S3 目标对象并流式校验 HTTP 200、content-length、实际接收字节数与本地计算的 SHA-256 一致。 */
async function verifyObject(key: string, expectedSize: number, digest: string) {
  const response = await requestS3('GET',key);
  try {
    if (response.statusCode !== 200 || response.headers['content-length'] !== String(expectedSize)) {
      throw Error('REMOTE_OBJECT_MISMATCH');
    }
    const hash = createHash('sha256');
    let length = 0;
    for await (const chunk of response) {
      length += chunk.length;
      if (length > expectedSize) throw Error('REMOTE_OBJECT_MISMATCH');
      hash.update(chunk);
    }
    if (length !== expectedSize || hash.digest('hex') !== digest) throw Error('REMOTE_OBJECT_MISMATCH');
  } finally {
    response.destroy();
  }
}

/**
 * 按清单将本地存储目录下的对象规划或迁移至 S3。
 * apply=true 时按条件上传（200 为新写入，412 为远端已存在同名对象），随后回读验签并确认源文件未在途变动。
 */
export async function migrateStorage({root,manifest,apply}: {root:string; manifest:string; apply:boolean}) {
  const keys = await manifestKeys(manifest);
  const directory = await realpath(root);
  if (!(await stat(directory)).isDirectory()) throw Error('INVALID_STORAGE_ROOT');
  let bytes = 0, copied = 0, existing = 0;
  for (const key of keys) {
    try {
      const path = await resolveLocalStoragePath(directory,key);
      // 使用 O_NOFOLLOW 打开文件句柄，防止路径解析后文件被替换为指向敏感路径的符号链接
      const file = await open(path,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size < 1 || !Number.isSafeInteger(bytes+info.size)) throw Error('INVALID_SOURCE_OBJECT');
        bytes += info.size;
        if (!apply) continue;
        const result = await putS3File(file,key,inferMimeType(key));
        // 仅接受 200（新建）或 412（远端已存在，后续仍通过 verifyObject 校验内容一致）
        if (result.status !== 200 && result.status !== 412) throw Error('REMOTE_UPLOAD_FAILED');
        await verifyObject(key,result.size,result.digest);
        // 复核上传前后文件大小与时间戳，若迁移途中被覆写则立即报错阻断
        const current = await file.stat();
        if (current.size !== info.size || current.mtimeMs !== info.mtimeMs || current.ctimeMs !== info.ctimeMs || result.size !== info.size) throw Error('SOURCE_OBJECT_CHANGED');
        if (result.status === 200) copied++;
        else existing++;
      } finally { await file.close(); }
    } catch (error) {
      // 仅透传规范化大写内部错误码并附带出错对象键，折叠底层文件系统或网络错误细节
      const message = error instanceof Error ? error.message : '';
      const code = /^[A-Z_]{4,48}$/.test(message) ? message : 'OBJECT_UNAVAILABLE';
      throw Error(`${code} ${key}`,{cause:error});
    }
  }
  return {mode:apply?'apply':'plan',objects:keys.length,bytes,copied,existing};
}
