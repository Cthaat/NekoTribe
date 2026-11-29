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


const AVATAR_MIME_TYPES = new Set([
  'image/gif',
  'image/jpeg',
  'image/png'
]);

const IMAGE_MEDIA_MIME_TYPES = new Set([
  'image/avif',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp'
]);

const RICH_MEDIA_MIME_TYPES = new Set([
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'video/mp4',
  'video/ogg',
  'video/webm'
]);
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
const ARCHIVE_MEDIA_MIME_TYPES = new Set([
  'application/gzip',
  'application/vnd.rar',
  'application/x-7z-compressed',
  'application/x-rar-compressed',
  'application/x-tar',
  'application/zip'
]);
const MEDIA_MIME_TYPES = new Set([
  ...IMAGE_MEDIA_MIME_TYPES,
  ...RICH_MEDIA_MIME_TYPES,
  ...DOCUMENT_MEDIA_MIME_TYPES,
  ...ARCHIVE_MEDIA_MIME_TYPES
]);

const AVATAR_MAX_SIZE = 10 * 1024 * 1024;
const MEDIA_MAX_SIZE = 500 * 1024 * 1024;
const FALLBACK_FILE_EXTENSION = '.bin';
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

let cachedProvider: StorageProvider | null = null;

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

function normalizeMimeType(
  mimeType: string | null | undefined
): string {
  return mimeType?.split(';')[0]?.trim().toLowerCase() ?? '';
}

function inferMimeTypeFromExtension(
  extension: string
): string {
  return MIME_BY_EXTENSION[extension.toLowerCase()] ?? '';
}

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

function buildDateSegments(date: Date): string[] {
  return [
    String(date.getUTCFullYear()),
    String(date.getUTCMonth() + 1).padStart(2, '0')
  ];
}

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

export function buildPublicUrlForKey(key: string): string {
  const config = getStorageConfig();
  const relativeUrl = `${config.publicBasePath}/${normalizeStorageKey(key)}`;
  const baseUrl = config.cdnBaseUrl || config.publicBaseUrl;

  if (!baseUrl) {
    return relativeUrl;
  }

  return new URL(relativeUrl, `${baseUrl}/`).toString();
}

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

function emptyFileMetadata(): FileMetadata {
  return {
    width: null,
    height: null,
    duration: null
  };
}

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

async function removeTempFile(filePath: string): Promise<void> {
  await fs.promises.rm(filePath, { force: true });
}

export function getStorageProvider(): StorageProvider {
  return getProvider();
}

export function getStorageTempDir(): string {
  return path.join(getStorageConfig().rootPath, 'temp');
}

export async function ensureStorageTempDir(): Promise<string> {
  return await ensureLocalStorageDirectory(getStorageConfig().rootPath,'temp');
}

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

export function normalizeNullableStoragePublicUrl(
  publicUrl: string | null
): string | null {
  return publicUrl
    ? normalizeStoragePublicUrl(publicUrl)
    : null;
}

export function normalizeAvatarPublicUrl(
  publicUrl: string | null | undefined
): string {
  return normalizeStoragePublicUrl(publicUrl ?? '');
}

export async function deleteManagedObject(
  storageKey: string
): Promise<void> {
  const provider = getProvider();
  await provider.deleteObject(normalizeLocalStorageKey(storageKey));
}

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

export async function storeAvatarFile(
  userId: number,
  file: File
): Promise<StoredManagedFile> {
  const validated = await validateAvatarFile(file);
  return storeValidatedAvatarFile(userId, file.filepath, validated);
}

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

export async function storePostMediaFile(
  userId: number,
  file: File,
  privateScope?: 'chat' | 'post',
  withPreviews = false
): Promise<StoredManagedMedia> {
  const provider = getProvider();
  const validated = await validateMediaFile(file);
  const publicKey = buildPostMediaStorageKey(userId, validated.mediaType, validated.extension);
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

async function storePreviewSet(
  provider: StorageProvider,
  original: StorageSaveInput,
  preview: NonNullable<Awaited<ReturnType<typeof renderPreviews>>>
) {
  const owned: StoredObject[] = [];
  const dir = await ensureLocalStorageDirectory(getStorageConfig().rootPath, 'temp/media-reconciliation');
  const record = path.join(dir, randomUUID() + '.jsonl');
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
    for (const item of owned.reverse()) {
      try {
        await provider.deleteObject(item.key);
        await append({ removed: item.key });
      } catch { console.warn('media cleanup pending', {record: path.basename(record)}); }
    }
    throw new StorageHttpError(503,'媒体存储暂不可用');
  } finally {
    await journal.close().catch(() => console.warn('media journal close pending', {record: path.basename(record)}));
    if (finished) await fs.promises.unlink(record).catch(() => console.warn('media journal cleanup pending', {record: path.basename(record)}));
  }
}

export async function discardUploadedFile(
  file: File
): Promise<void> {
  await removeTempFile(file.filepath);
}
