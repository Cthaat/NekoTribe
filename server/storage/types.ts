// 服务端存储子系统公共类型定义：涵盖存储后端配置、能力声明、读写契约、
// StorageProvider 抽象接口以及上传校验与持久化后的托管媒体模型。
import type { Readable } from 'node:stream';

// 受支持的底层对象存储后端类型。
export type StorageType = 'local' | 's3';

// 对象访问可见性：public 可经公开前缀直出，private 仅允许鉴权接口代理读取。
export type StorageVisibility = 'public' | 'private';

// 业务层受管媒体大类，用于分目录存储及前端渲染策略选择。
export type ManagedMediaType =
  | 'image'
  | 'gif'
  | 'video'
  | 'audio'
  | 'file';

// 存储提供者支持的高级特性标志集合。
export interface StorageCapabilities {
  multipartUpload: boolean;
  cdn: boolean;
  privateObjects: boolean;
}

// 从本地临时路径写入对象存储的输入参数。
export interface StorageSaveInput {
  key: string;
  sourcePath: string;
  contentType: string;
  visibility?: StorageVisibility;
}

// 持久化完成后返回的底层对象元信息（私密对象的 url 为空串）。
export interface StoredObject {
  key: string;
  url: string;
  contentType: string;
  size: number;
  visibility: StorageVisibility;
}

// 对象读取请求参数：支持单段字节范围（Range）与仅取元信息的 HEAD 请求。
export interface StorageReadRequest {
  rangeHeader?: string | null;
  headOnly?: boolean;
}

// 对象读取响应结果：封装 HTTP 状态码（200/206）、响应头与可读字节流。
export interface StorageReadResult {
  statusCode: number;
  headers: Record<string, string>;
  stream: Readable;
}

// 底层存储后端抽象契约，由 LocalStorageProvider 与 S3StorageProvider 分别实现。
export interface StorageProvider {
  readonly type: StorageType;
  readonly capabilities: StorageCapabilities;
  saveFromPath(
    input: StorageSaveInput
  ): Promise<StoredObject>;
  deleteObject(key: string): Promise<void>;
  getPublicUrl(
    key: string,
    visibility?: StorageVisibility
  ): string;
  readObject(
    key: string,
    request: StorageReadRequest
  ): Promise<StorageReadResult>;
  readPrivateObject(
    key: string,
    request: StorageReadRequest
  ): Promise<StorageReadResult>;
}

// 运行时存储配置对象，由 server/storage/config.ts 解析环境变量生成。
export interface StorageConfig {
  type: StorageType;
  rootPath: string;
  publicBasePath: string;
  publicBaseUrl: string | null;
  cdnBaseUrl: string | null;
}

// 图片/音视频探测出的尺寸与时长（秒）元数据，不可用字段为 null。
export interface FileMetadata {
  width: number | null;
  height: number | null;
  duration: number | null;
}

// 通过类型与体积校验后的上传文件基础描述。
export interface ValidatedFile {
  originalName: string;
  mimeType: string;
  extension: string;
  size: number;
}

// 头像文件校验结果（扩展自基础校验结果，便于类型区分）。
export interface ValidatedAvatarFile extends ValidatedFile {}

// 帖子/聊天媒体文件校验结果，额外附带归类媒体类型与探测元数据。
export interface ValidatedMediaFile extends ValidatedFile {
  mediaType: ManagedMediaType;
  metadata: FileMetadata;
}

// 带用户原始文件名的已存储托管对象（用于头像等单文件场景）。
export interface StoredManagedFile extends StoredObject {
  originalName: string;
}

// 已存储的完整媒体对象：在基础对象上扩展媒体分类、元数据、缩略图 URL 及可选预览变体集。
export interface StoredManagedMedia extends StoredManagedFile {
  mediaType: ManagedMediaType;
  metadata: FileMetadata;
  thumbnailUrl: string | null;
  previews?: {thumb:StoredObject; medium:StoredObject; blurhash:string} | null;
}
