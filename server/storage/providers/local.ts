// 本地文件系统 StorageProvider 实现：将上传临时文件独占迁入本地根目录，
// 隔离公开与私密命名空间读写，并协同 local-path 与 http 模块防御符号链接逃逸与覆盖写入。
import fs from 'node:fs';
import {isPrivateStorageKey, normalizeLocalStorageKey, reservedStoragePrefix, resolveLocalStoragePath} from '../local-path';
import {
  createLocalReadResult,
  StorageHttpError
} from '../http';
import type {
  StorageCapabilities,
  StorageConfig,
  StorageProvider,
  StorageReadRequest,
  StorageReadResult,
  StorageSaveInput,
  StoredObject,
  StorageVisibility
} from '../types';

// 本地存储能力描述：支持私密对象隔离读取，不提供直传分片上传与 CDN 加速能力。
const LOCAL_CAPABILITIES: StorageCapabilities = {
  multipartUpload: false,
  cdn: false,
  privateObjects: true
};

// 校验公开访问存储键；若命中 temp/private 保留前缀一律返回 404 以隐藏敏感对象存在性。
function publicStorageKey(key: string): string {
  const normalized = normalizeLocalStorageKey(key);
  if (reservedStoragePrefix(normalized)) {
    throw new StorageHttpError(404, '文件不存在');
  }
  return normalized;
}

// 依据存储配置将公开存储键拼接为相对路径或完整公开/CDN URL。
function buildPublicUrl(
  config: StorageConfig,
  key: string
): string {
  const relativeUrl = `${config.publicBasePath}/${key}`;
  const baseUrl = config.cdnBaseUrl || config.publicBaseUrl;

  if (!baseUrl) {
    return relativeUrl;
  }

  return new URL(relativeUrl, `${baseUrl}/`).toString();
}

// 基于本地磁盘目录实现的 StorageProvider。
export class LocalStorageProvider
  implements StorageProvider
{
  readonly type = 'local' as const;
  readonly capabilities = LOCAL_CAPABILITIES;

  constructor(private readonly config: StorageConfig) {}

  // 将逻辑键安全解析为根目录下的真实文件系统绝对路径（按需逐级创建父目录）。
  private async resolveAbsolutePath(key: string,createParents=false): Promise<string> {
    return await resolveLocalStoragePath(this.config.rootPath,key,createParents);
  }


  // 通过 COPYFILE_EXCL 独占复制后删除临时源文件：既兼容跨卷/跨挂载点移动，
  // 又保证目标文件已存在时立即失败，避免静默覆盖已有托管对象。
  private async moveFile(
    sourcePath: string,
    targetPath: string
  ): Promise<void> {
    await fs.promises.copyFile(sourcePath,targetPath,fs.constants.COPYFILE_EXCL);
    await fs.promises.rm(sourcePath,{force:true});
  }

  // 将本地临时文件持久化为公开或私密对象；私密对象要求键前缀归属 private/ 且不生成公开 URL。
  async saveFromPath(
    input: StorageSaveInput
  ): Promise<StoredObject> {
    const visibility: StorageVisibility =
      input.visibility || 'public';
    const key=normalizeLocalStorageKey(input.key);
    if (visibility === 'private' && !isPrivateStorageKey(key)) {
      throw new StorageHttpError(400, '非法存储路径');
    }
    const url = visibility === 'private' ? '' : this.getPublicUrl(key);
    const absolutePath = await this.resolveAbsolutePath(key,true);
    const stat=await fs.promises.stat(input.sourcePath);
    if(!stat.isFile())throw new StorageHttpError(400,'上传文件不可用');
    await this.moveFile(input.sourcePath, absolutePath);

    return {
      key,
      url,
      contentType: input.contentType,
      size: stat.size,
      visibility
    };
  }

  // 幂等删除托管对象：拒绝删除非私密保留前缀（如 temp/），目标不存在（ENOENT）时静默成功。
  async deleteObject(key: string): Promise<void> {
    key = normalizeLocalStorageKey(key);
    if (reservedStoragePrefix(key) && !isPrivateStorageKey(key)) {
      throw new StorageHttpError(400, '非法存储路径');
    }
    try {
      const absolutePath = await this.resolveAbsolutePath(key);
      await fs.promises.rm(absolutePath, { force: true });
    } catch(error) { if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error; }
  }

  // 为公开对象生成对外访问 URL；非公开对象拒绝暴露直接 URL 并返回 404。
  getPublicUrl(
    key: string,
    visibility: StorageVisibility = 'public'
  ): string {
    if (visibility !== 'public') {
      throw new StorageHttpError(404, '文件不存在');
    }
    return buildPublicUrl(this.config, publicStorageKey(key));
  }

  // 读取公开对象（自动拦截 temp/private 前缀）。
  async readObject(
    key: string,
    request: StorageReadRequest
  ): Promise<StorageReadResult> {
    return this.readFile(publicStorageKey(key), request);
  }

  // 读取私密对象（仅允许 private/chat/ 与 private/post/ 作用域键）。
  async readPrivateObject(
    key: string,
    request: StorageReadRequest
  ): Promise<StorageReadResult> {
    const normalized = normalizeLocalStorageKey(key);
    if (!isPrivateStorageKey(normalized)) {
      throw new StorageHttpError(404, '文件不存在');
    }
    return this.readFile(normalized, request);
  }

  // 统一本地文件读取逻辑：解析安全路径并构建 HTTP 流响应，映射 ENOENT -> 404、ELOOP -> 400。
  private async readFile(
    key: string,
    request: StorageReadRequest
  ): Promise<StorageReadResult> {
    try {
      const absolutePath = await this.resolveAbsolutePath(key);
      return await createLocalReadResult(absolutePath, request);
    } catch (error) {
      const maybeError = error as NodeJS.ErrnoException;
      if (maybeError.code === 'ENOENT') {
        throw new StorageHttpError(404, '文件不存在');
      }
      // O_NOFOLLOW 打开符号链接时内核返回 ELOOP，统一转换为非法路径错误。
      if (maybeError.code === 'ELOOP') throw new StorageHttpError(400,'非法存储路径');
      throw error;
    }
  }
}
