// 服务端统一存储门面：封装头像与帖子/聊天媒体的类型校验、元数据提取、存储键与公开 URL 互转、
// 预览图集带对账日志的原子化写入回滚，以及 LocalStorageProvider / S3StorageProvider 单例调度。
// 上游由各类上传/删除 API 路由和分片对象校验模块调用；下游协调底层 Provider、sharp 与 ffprobe。
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { File } from 'formidable';
import { fileTypeFromFile } from 'file-type';
import sharp from 'sharp';
import ffprobe from 'ffprobe-static';
import { getStorageConfig } from './config';
import { pcmWaveDuration, probeRichMedia } from './media-probe';
import { StorageHttpError } from './http';
import { renderPreviews } from './media-previews';
import { LocalStorageProvider } from './providers/local';
import {ensureLocalStorageDirectory, normalizeLocalStorageKey, reservedStoragePrefix} from './local-path';
import { S3StorageProvider } from './providers/s3';
import type {
  FileMetadata,
  ManagedMediaType,
  StorageProvider,
  StorageSaveInput,
  StoredObject,
  StoredManagedFile,
  StoredManagedMedia,
  ValidatedAvatarFile,
  ValidatedMediaFile
} from './types';


// 允许上传的头像 MIME 白名单（限定静态/动图通用图片格式）。
const AVATAR_MIME_TYPES = new Set([
  'image/gif',
  'image/jpeg',
  'image/png'
]);

// 允许作为图片类媒体上传的 MIME 白名单。
const IMAGE_MEDIA_MIME_TYPES = new Set([
  'image/avif',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp'
]);

// 允许作为音视频富媒体上传且需要 ffprobe/WAV 元数据探测的 MIME 白名单。
const RICH_MEDIA_MIME_TYPES = new Set([
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'video/mp4',
  'video/ogg',
  'video/webm'
]);
// 文档与文本类附件 MIME 白名单。
const DOCUMENT_MEDIA_MIME_TYPES = new Set([
  'application/json',
  'application/msword',
  'application/pdf',
  'application/rtf',
  'application/vnd.ms-excel',
  'application/vnd.ms-powerpoint',
  'application/vnd.oasis.opendocument.presentation',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/xml',
  'text/csv',
  'text/markdown',
  'text/plain',
  'text/tab-separated-values',
  'text/xml'
]);
// 压缩归档类附件 MIME 白名单。
const ARCHIVE_MEDIA_MIME_TYPES = new Set([
  'application/gzip',
  'application/vnd.rar',
  'application/x-7z-compressed',
  'application/x-rar-compressed',
  'application/x-tar',
  'application/zip'
]);
// 所有受支持普通媒体/附件 MIME 的并集（供三端共享白名单判定）。
const MEDIA_MIME_TYPES = new Set([
  ...IMAGE_MEDIA_MIME_TYPES,
  ...RICH_MEDIA_MIME_TYPES,
  ...DOCUMENT_MEDIA_MIME_TYPES,
  ...ARCHIVE_MEDIA_MIME_TYPES
]);

// 头像（10MB）与普通媒体/附件（500MB）单文件大小上限及缺省扩展名。
const AVATAR_MAX_SIZE = 10 * 1024 * 1024;
const MEDIA_MAX_SIZE = 500 * 1024 * 1024;
const FALLBACK_FILE_EXTENSION = '.bin';
// 文本/文档/压缩包等魔数可能无法唯一识别的文件，通过扩展名补全 MIME 类型。
const MIME_BY_EXTENSION: Record<string, string> = {
  '.7z': 'application/x-7z-compressed',
  '.csv': 'text/csv',
  '.doc': 'application/msword',
  '.docx':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.gz': 'application/gzip',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.pdf': 'application/pdf',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx':
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.rar': 'application/vnd.rar',
  '.rtf': 'application/rtf',
  '.tar': 'application/x-tar',
  '.tsv': 'text/tab-separated-values',
  '.txt': 'text/plain',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx':
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xml': 'application/xml',
  '.zip': 'application/zip'
};

export const STORAGE_AVATAR_MAX_SIZE = AVATAR_MAX_SIZE;
export const STORAGE_MEDIA_MAX_SIZE = MEDIA_MAX_SIZE;
export const DEFAULT_AVATAR_STORAGE_KEY =
  'default-avatar.png';

// 进程级缓存的 StorageProvider 单例，按当前 STORAGE_TYPE 懒初始化。
let cachedProvider: StorageProvider | null = null;

// 归一化存储对象键并防御空路径与 `..` 目录穿越，用于 URL 拼接与反解场景。
function normalizeStorageKey(key: string): string {
  const normalized = key
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  const safe = path.posix.normalize(normalized);

  if (
    !safe ||
    safe === '.' ||
    safe.startsWith('../') ||
    safe.includes('/../')
  ) {
    throw new StorageHttpError(400, '非法存储路径');
  }

  return safe;
}

// 依次按“魔数探测扩展名 > 原始文件名扩展名 > .bin”确定最终落盘扩展名。
function pickDetectedExtension(
  detectedExt: string | undefined,
  fallbackName: string
): string {
  if (detectedExt) {
    return `.${detectedExt.toLowerCase()}`;
  }

  const fallbackExt = path.extname(fallbackName).toLowerCase();
  if (fallbackExt) {
    return fallbackExt;
  }

  return FALLBACK_FILE_EXTENSION;
}

// 剥离 MIME 类型中 `; charset=...` 等附加参数并统一转为小写。
function normalizeMimeType(
  mimeType: string | null | undefined
): string {
  return mimeType?.split(';')[0]?.trim().toLowerCase() ?? '';
}

// 基于文件扩展名查找对应的文档/压缩包 MIME，未命中返回空串。
function inferMimeTypeFromExtension(
  extension: string
): string {
  return MIME_BY_EXTENSION[extension.toLowerCase()] ?? '';
}

// 将标准 MIME 类型归类为业务层 ManagedMediaType（单独区分 gif 与普通图片）。
function inferManagedMediaType(
  mimeType: string
): ManagedMediaType {
  if (mimeType === 'image/gif') {
    return 'gif';
  }

  if (IMAGE_MEDIA_MIME_TYPES.has(mimeType)) {
    return 'image';
  }

  if (mimeType.startsWith('video/')) {
    return 'video';
  }

  if (mimeType.startsWith('audio/')) {
    return 'audio';
  }

  return 'file';
}

// 生成 UTC 年/月两级目录分段，用于分散单目录文件量。
function buildDateSegments(date: Date): string[] {
  return [
    String(date.getUTCFullYear()),
    String(date.getUTCMonth() + 1).padStart(2, '0')
  ];
}

// 生成头像存储键：avatars/<userId>/<YYYY>/<MM>/<uuid><ext>。
function buildAvatarStorageKey(
  userId: number,
  extension: string
): string {
  return normalizeStorageKey(
    path.posix.join(
      'avatars',
      String(userId),
      ...buildDateSegments(new Date()),
      `${randomUUID()}${extension}`
    )
  );
}

// 按媒体类别分桶生成帖子媒体公开存储键：posts/<bucket>/<userId>/<YYYY>/<MM>/<uuid><ext>。
function buildPostMediaStorageKey(
  userId: number,
  mediaType: ManagedMediaType,
  extension: string
): string {
  const bucket =
    mediaType === 'video'
      ? 'videos'
      : mediaType === 'audio'
        ? 'audio'
        : mediaType === 'file'
          ? 'files'
          : 'images';

  return normalizeStorageKey(
    path.posix.join(
      'posts',
      bucket,
      String(userId),
      ...buildDateSegments(new Date()),
      `${randomUUID()}${extension}`
    )
  );
}

// 根据存储键构造规范公开访问 URL：优先拼接 cdnBaseUrl，其次 publicBaseUrl，均未配置时返回相对路径。
export function buildPublicUrlForKey(key: string): string {
  const config = getStorageConfig();
  const relativeUrl = `${config.publicBasePath}/${normalizeStorageKey(key)}`;
  const baseUrl = config.cdnBaseUrl || config.publicBaseUrl;

  if (!baseUrl) {
    return relativeUrl;
  }

  return new URL(relativeUrl, `${baseUrl}/`).toString();
}

// 懒创建并返回当前进程唯一的 StorageProvider 实例（S3 或本地文件系统）。
function getProvider(): StorageProvider {
  if (cachedProvider) {
    return cachedProvider;
  }

  const config = getStorageConfig();
  cachedProvider =
    config.type === 's3'
      ? new S3StorageProvider(config)
      : new LocalStorageProvider(config);

  return cachedProvider;
}

// 读取上传临时文件头魔数，并结合原始文件名与客户端声明 MIME 判定最终文件类型。
async function detectUploadedFile(
  file: File
): Promise<{
  extension: string;
  mimeType: string;
  originalName: string;
}> {
  const detected = await fileTypeFromFile(file.filepath);
  const originalName =
    file.originalFilename || path.basename(file.filepath);
  return {
    ...selectMediaFileType(originalName, file.mimetype, detected),
    originalName
  };
}

// The actual file-type detector runs separately; this function defines the
// fallback and allowlist policy shared by the three backends.
// 三端统一的媒体类型裁决策略：魔数探测 MIME 优先级最高；当客户端仅传通用
// `application/octet-stream` 时优先改用扩展名推断 MIME，最后对照受支持白名单返回结果。
export function selectMediaFileType(
  originalName: string,
  uploadedType: string | null | undefined,
  detected?: { ext: string; mime: string }
): {
  extension: string;
  mimeType: string;
  mediaType: ManagedMediaType;
  supported: boolean;
} {
  const extension = pickDetectedExtension(
    detected?.ext,
    originalName
  );
  const detectedMimeType = normalizeMimeType(detected?.mime);
  const uploadedMimeType = normalizeMimeType(uploadedType);
  const extensionMimeType = inferMimeTypeFromExtension(extension);
  const fallbackMimeType =
    uploadedMimeType === 'application/octet-stream'
      ? extensionMimeType || uploadedMimeType
      : uploadedMimeType;
  const mimeType =
    detectedMimeType || fallbackMimeType || extensionMimeType;
  return {
    extension,
    mimeType,
    mediaType: inferManagedMediaType(mimeType),
    supported: MEDIA_MIME_TYPES.has(mimeType)
  };
}

// 通过 sharp 读取图片宽高元数据（图片无时长概念，duration 恒为 null）。
async function readImageMetadata(
  filePath: string
): Promise<FileMetadata> {
  const metadata = await sharp(filePath).metadata();

  return {
    width: metadata.width ?? null,
    height: metadata.height ?? null,
    duration: null
  };
}

// 调用 ffprobe 提取音视频元数据；当 WAV 文件未能从 ffprobe 获得时长时回退至 PCM 头解析。
async function readRichMediaMetadata(
  filePath: string,
  mimeType: string,
): Promise<FileMetadata> {
  const binary = process.env.FFPROBE_PATH?.trim() || (typeof ffprobe === 'string' ? ffprobe : ffprobe.path);
  const metadata = await probeRichMedia(binary, filePath, mimeType) ?? emptyFileMetadata();
  if (mimeType === 'audio/wav' && metadata.duration === null) {
    metadata.duration = await pcmWaveDuration(filePath);
  }
  return metadata;
}

// 构造全空元数据占位对象，用于不支持探测或探测失败时的安全降级。
function emptyFileMetadata(): FileMetadata {
  return {
    width: null,
    height: null,
    duration: null
  };
}

// 按媒体类型分发元数据提取（图片走 sharp，音视频走 ffprobe/WAV 解析）；
// 任意探测异常均吞并降级为空元数据，避免因元数据工具异常阻断正常文件上传。
export async function readManagedMediaMetadata(
  filePath: string,
  mediaType: ManagedMediaType,
  mimeType: string
): Promise<FileMetadata> {
  try {
    if (mediaType === 'image' || mediaType === 'gif') {
      return await readImageMetadata(filePath);
    }

    if (RICH_MEDIA_MIME_TYPES.has(mimeType)) {
      return await readRichMediaMetadata(filePath, mimeType);
    }
  } catch {
    return emptyFileMetadata();
  }

  return emptyFileMetadata();
}

// 忽略不存在错误地强制删除临时文件。
async function removeTempFile(filePath: string): Promise<void> {
  await fs.promises.rm(filePath, { force: true });
}

// 对外暴露当前配置的 StorageProvider 单例。
export function getStorageProvider(): StorageProvider {
  return getProvider();
}

// 返回本地存储临时目录路径（<rootPath>/temp）。
export function getStorageTempDir(): string {
  return path.join(getStorageConfig().rootPath, 'temp');
}

// 安全校验并确保本地存储临时目录存在（防止中间符号链接逃逸）。
export async function ensureStorageTempDir(): Promise<string> {
  return await ensureLocalStorageDirectory(getStorageConfig().rootPath,'temp');
}

// 将托管资源的公开 URL 反解为内部存储键：
// 兼容当前 publicBasePath 及历史 /storage/、/uploads/、/upload/ 前缀，
// 支持相对路径和与当前 CDN/站点同源的绝对 URL；外链或非托管路径返回 null。
export function managedPublicUrlToStorageKey(
  publicUrl: string
): string | null {
  const config = getStorageConfig();
  const publicPrefixes = [
    `${config.publicBasePath}/`,
    '/storage/',
    '/uploads/',
    '/upload/'
  ].filter(
    (value, index, array) => array.indexOf(value) === index
  );

  for (const prefix of publicPrefixes) {
    if (publicUrl.startsWith(prefix)) {
      return normalizeStorageKey(publicUrl.slice(prefix.length));
    }
  }

  const baseUrl = config.cdnBaseUrl || config.publicBaseUrl;
  if (!baseUrl) {
    return null;
  }

  // 仅当绝对 URL 与配置的公开/CDN 基准同源时才尝试剥离前缀，防止误将外部站点 URL 当作托管键。
  try {
    const parsed = new URL(publicUrl);
    const base = new URL(`${baseUrl}/`);
    if (parsed.origin !== base.origin) {
      return null;
    }
    for (const prefix of publicPrefixes) {
      if (parsed.pathname.startsWith(prefix)) {
        return normalizeStorageKey(
          parsed.pathname.slice(prefix.length)
        );
      }
    }
    return null;
  } catch {
    return null;
  }
}

// 规范化公开资源 URL：空值或默认头像别名统一映射至默认头像公开地址；
// 托管资源重写为当前 CDN/域名下的标准地址；外部非托管 URL 原样保留。
export function normalizeStoragePublicUrl(
  publicUrl: string
): string {
  const trimmed = publicUrl.trim();
  if (
    !trimmed ||
    trimmed === '/default-avatar.png' ||
    trimmed === 'default-avatar.png'
  ) {
    return buildPublicUrlForKey(DEFAULT_AVATAR_STORAGE_KEY);
  }

  const managedKey = managedPublicUrlToStorageKey(trimmed);
  if (managedKey) {
    return buildPublicUrlForKey(managedKey);
  }

  return trimmed;
}

// 可空 URL 规范化封装：null 原样透传，非空字符串交由 normalizeStoragePublicUrl 处理。
export function normalizeNullableStoragePublicUrl(
  publicUrl: string | null
): string | null {
  return publicUrl
    ? normalizeStoragePublicUrl(publicUrl)
    : null;
}

// 规范化用户头像 URL，缺失或空值时自动回退至默认头像公开 URL。
export function normalizeAvatarPublicUrl(
  publicUrl: string | null | undefined
): string {
  return normalizeStoragePublicUrl(publicUrl ?? '');
}

// 直接按受校验的存储键删除托管对象。
export async function deleteManagedObject(
  storageKey: string
): Promise<void> {
  const provider = getProvider();
  await provider.deleteObject(normalizeLocalStorageKey(storageKey));
}

// 根据公开 URL 删除托管对象；显式过滤 temp/private 等保留前缀，防止公开引用误删私有或临时对象。
export async function deletePublicFileReference(
  publicUrl: string | null | undefined
): Promise<void> {
  if (!publicUrl) {
    return;
  }

  const managedKey = managedPublicUrlToStorageKey(publicUrl);
  if (managedKey && !reservedStoragePrefix(managedKey)) {
    await deleteManagedObject(managedKey);
    return;
  }
}

// 优先按 storageKey 删除托管对象，缺失时回退按 publicUrl 反解删除。
export async function deleteStorageReference(input: {
  storageKey?: string | null;
  publicUrl?: string | null;
}): Promise<void> {
  if (input.storageKey) {
    await deleteManagedObject(input.storageKey);
    return;
  }

  await deletePublicFileReference(input.publicUrl);
}

// 校验上传头像文件的真实 MIME 类型（仅 jpg/png/gif）及 10MB 体积上限。
export async function validateAvatarFile(
  file: File
): Promise<ValidatedAvatarFile> {
  const detected = await detectUploadedFile(file);

  if (!AVATAR_MIME_TYPES.has(detected.mimeType)) {
    throw new StorageHttpError(
      400,
      '头像仅支持 jpg、png、gif 图片'
    );
  }

  if ((file.size || 0) > AVATAR_MAX_SIZE) {
    throw new StorageHttpError(
      400,
      '头像文件不能超过 10MB'
    );
  }

  return {
    originalName: detected.originalName,
    mimeType: detected.mimeType,
    extension: detected.extension,
    size: file.size || 0
  };
}

// 校验上传媒体/附件文件的真实 MIME 白名单与 500MB 体积上限，并同步提取宽高/时长元数据。
export async function validateMediaFile(
  file: File
): Promise<ValidatedMediaFile> {
  const detected = await detectUploadedFile(file);

  if (!MEDIA_MIME_TYPES.has(detected.mimeType)) {
    throw new StorageHttpError(
      400,
      '仅支持图片、视频、音频、文档、文本或压缩包文件'
    );
  }

  if ((file.size || 0) > MEDIA_MAX_SIZE) {
    throw new StorageHttpError(
      400,
      '文件不能超过 500MB'
    );
  }

  const mediaType = inferManagedMediaType(detected.mimeType);
  const metadata = await readManagedMediaMetadata(
    file.filepath,
    mediaType,
    detected.mimeType
  );

  return {
    originalName: detected.originalName,
    mimeType: detected.mimeType,
    extension: detected.extension,
    size: file.size || 0,
    mediaType,
    metadata
  };
}

// 校验并保存用户头像到当前存储后端。
export async function storeAvatarFile(
  userId: number,
  file: File
): Promise<StoredManagedFile> {
  const validated = await validateAvatarFile(file);
  return storeValidatedAvatarFile(userId, file.filepath, validated);
}

// 将已通过校验的头像临时文件写入持久化存储，返回含原始文件名的托管对象信息。
export async function storeValidatedAvatarFile(
  userId: number,
  sourcePath: string,
  validated: ValidatedAvatarFile
): Promise<StoredManagedFile> {
  const stored = await getProvider().saveFromPath({
    key: buildAvatarStorageKey(userId, validated.extension),
    sourcePath,
    contentType: validated.mimeType
  });

  return {
    ...stored,
    originalName: validated.originalName
  };
}

// 校验并存储帖子或私密聊天媒体文件：
// - privateScope 存在时落入 private/<scope>/... 并将可见性设为 private（不生成公开预览）；
// - 公开 PNG/JPEG 且开启 withPreviews 时渲染缩略图/中等图与 BlurHash，并通过对账日志保证变体集写入一致性。
export async function storePostMediaFile(
  userId: number,
  file: File,
  privateScope?: 'chat' | 'post',
  withPreviews = false
): Promise<StoredManagedMedia> {
  const provider = getProvider();
  const validated = await validateMediaFile(file);
  const publicKey = buildPostMediaStorageKey(userId, validated.mediaType, validated.extension);
  // 仅公开静态 PNG/JPEG 在显式启用 withPreviews 时生成预览变体，避免私密文件泄露或无谓重编码。
  const preview = !privateScope && withPreviews &&
    ['image/png','image/jpeg'].includes(validated.mimeType)
    ? await renderPreviews(file.filepath,path.dirname(file.filepath)) : null;
  const original: StorageSaveInput = {
    key: privateScope ? `private/${privateScope}/${publicKey.slice('posts/'.length)}` : publicKey,
    visibility: privateScope ? 'private' : 'public',
    sourcePath: file.filepath,
    contentType: validated.mimeType
  };
  const { stored, variants } = preview
    ? await storePreviewSet(provider, original, preview).catch(() => { throw new StorageHttpError(503,'媒体存储暂不可用'); })
    : { stored: await provider.saveFromPath(original), variants: null };
  return {
    ...stored,
    originalName: validated.originalName,
    mediaType: validated.mediaType,
    metadata: validated.metadata,
    thumbnailUrl: variants?.thumb.url ?? null,
    previews: variants
  };
}

// 借助本地持久化 JSONL 对账日志顺序写入原图及 thumb/medium 预览图：
// 每次尝试与确认创建均 sync 落盘；若中途失败仅逆序清理已确认创建（归属明确）的对象，
// 未确认状态的 PUT 保留给对账日志追踪，全部完成后移除日志文件。
async function storePreviewSet(
  provider: StorageProvider,
  original: StorageSaveInput,
  preview: NonNullable<Awaited<ReturnType<typeof renderPreviews>>>
) {
  const owned: StoredObject[] = [];
  const dir = await ensureLocalStorageDirectory(getStorageConfig().rootPath, 'temp/media-reconciliation');
  const record = path.join(dir, randomUUID() + '.jsonl');
  // 使用 wx 与 0600 权限独占创建对账日志，防止日志路径冲突或被非授权用户读取。
  const journal = await fs.promises.open(record, 'wx', 0o600);
  const append = async (entry: object) => {
    await journal.writeFile(JSON.stringify(entry) + '\n');
    await journal.sync();
  };
  const save = async (input: StorageSaveInput) => {
    await append({ attempt: input.key });
    const result = await provider.saveFromPath(input);
    owned.push(result);
    await append({ created: result.key });
    return result;
  };
  let finished = false;
  try {
    await append({ provider: provider.type, store: process.env.STORAGE_S3_STORE_ID ?? null, original: original.key });
    const stored = await save(original);
    const thumb = await save({key: original.key + '.thumb.jpg', sourcePath: preview.thumb, contentType: 'image/jpeg'});
    const medium = await save({key: original.key + '.medium.jpg', sourcePath: preview.medium, contentType: 'image/jpeg'});
    finished = true;
    return {stored, variants: {thumb, medium, blurhash: preview.blurhash}};
  } catch {
    // No Oracle work has started. Both providers create exclusively. Only a
    // successful save proves ownership; preserve an unacknowledged PUT.
    // 逆序回滚已确认写入的对象；清理失败时保留日志文件等待人工或后台任务对账。
    for (const item of owned.reverse()) {
      try {
        await provider.deleteObject(item.key);
        await append({ removed: item.key });
      } catch { console.warn('media cleanup pending', {record: path.basename(record)}); }
    }
    throw new StorageHttpError(503,'媒体存储暂不可用');
  } finally {
    await journal.close().catch(() => console.warn('media journal close pending', {record: path.basename(record)}));
    // 仅当整组对象全部成功落盘时删除对账日志，失败场景需保留日志以供事后核查。
    if (finished) await fs.promises.unlink(record).catch(() => console.warn('media journal cleanup pending', {record: path.basename(record)}));
  }
}

// 丢弃上传产生的临时文件（常用于校验失败或请求中止后的清理）。
export async function discardUploadedFile(
  file: File
): Promise<void> {
  await removeTempFile(file.filepath);
}
