export const B13_PART_SIZE = 8388608;
export const B13_MAX_FILE_SIZE = 524288000;
export const B13_MAX_PARTS = 63;
export const B13_MAX_FILE_NAME_BYTES = 255;
export const B13_MAX_ALT_TEXT_BYTES = 500;
export const B13_MAX_DESCRIPTION_BYTES = 1000;

export const B13_BLURHASH_ALPHABET =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';

const BLURHASH_REGEX = /^L[0-9A-Za-z#$%*+,.:;=?@[\]^_{|}~-]{27}$/;
const FILENAME_REGEX = /^(?!\.{1,2}$)[^/\\\x00-\x1F\x7F]+$/;
const MIME_TYPE_REGEX = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
const SHA256_REGEX = /^[0-9a-f]{64}$/;
const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const QUOTED_ETAG_REGEX = /^"[^"\r\n]+"$/;

const utf8Encoder = new TextEncoder();

export type B13AccessScope = 'public' | 'chat' | 'post';
export type B13MediaVariantSlot = 'thumb' | 'medium' | 'original';
export type B13UploadStage =
  | 'hashing'
  | 'initializing'
  | 'uploading-local'
  | 'uploading-parts'
  | 'completing'
  | 'completed'
  | 'failed';

export interface B13MediaVariants {
  thumb: string;
  medium: string;
  original: string;
}

export interface B13MediaUploadInitRequest {
  file_name: string;
  mime_type: string;
  file_size: number;
  sha256: string;
  access_scope: B13AccessScope;
  alt_text?: string;
  description?: string;
}

export interface B13LocalMediaUploadPlan {
  mode: 'local';
  upload_path: '/api/v2/media' | '/api/v2/media/private';
}

export interface B13S3PartDescriptor {
  part_number: number;
  url: string;
}

export interface B13S3MediaUploadPlan {
  mode: 's3';
  upload_id: string;
  expires_at: string;
  part_size: 8388608;
  parts: B13S3PartDescriptor[];
}

export type B13MediaUploadPlan = B13LocalMediaUploadPlan | B13S3MediaUploadPlan;

export interface B13CompletedPartReceipt {
  part_number: number;
  etag: string;
}

export interface B13MediaUploadReceipt {
  parts: B13CompletedPartReceipt[];
}

export interface B13UploadProgress {
  stage: B13UploadStage;
  fileName: string;
  mode?: 'local' | 's3';
  completedParts: number;
  totalParts: number;
  bytesSent: number;
  totalBytes: number;
  fraction: number;
  errorMessage?: string;
  retryable?: boolean;
}

export interface B13MediaAssetReceipt {
  media_id: number;
  media_type: string;
  file_name: string;
  public_url: string;
  file_size: number;
  mime_type: string;
  width: number | null;
  height: number | null;
  duration: number | null;
  thumbnail_url: string | null;
  alt_text: string | null;
  description: string | null;
  status: string;
  created_at: string;
  blurhash?: string;
  variants?: B13MediaVariants;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record);
  return actual.length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(record, key));
}

function privateContentPath(mediaId: number): string | null {
  return Number.isSafeInteger(mediaId) && mediaId > 0
    ? `/api/v2/media/${mediaId}/content`
    : null;
}

function usesContentRoute(value: string): boolean {
  try {
    const pathname = new URL(value, 'https://storage.invalid/').pathname;
    return pathname.startsWith('/api/v2/media/') ||
      decodeURIComponent(pathname).startsWith('/api/v2/media/');
  } catch {
    return false;
  }
}

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

export function normalizeB13MimeType(raw: string | null | undefined): string {
  const base = (raw ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  return isValidB13MimeType(base) ? base : 'application/octet-stream';
}

export function isValidB13FileName(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= B13_MAX_FILE_NAME_BYTES &&
    utf8ByteLength(value) <= B13_MAX_FILE_NAME_BYTES &&
    FILENAME_REGEX.test(value)
  );
}

export function isValidB13MimeType(value: string): boolean {
  return (
    value.length >= 1 &&
    value.length <= 100 &&
    MIME_TYPE_REGEX.test(value)
  );
}

export function isValidB13Sha256(value: string): boolean {
  return SHA256_REGEX.test(value);
}

export function isValidB13UuidV4(value: string): boolean {
  return UUID_V4_REGEX.test(value);
}

export function isValidB13QuotedEtag(value: string): boolean {
  return value.length >= 3 && value.length <= 256 && QUOTED_ETAG_REGEX.test(value);
}

export function expectedB13PartCount(fileSize: number): number {
  if (!Number.isSafeInteger(fileSize) || fileSize < 1 || fileSize > B13_MAX_FILE_SIZE) {
    throw new RangeError(`Invalid B1.3 file size: ${fileSize}`);
  }
  return Math.ceil(fileSize / B13_PART_SIZE);
}

export function isValidB13AccessScope(value: unknown): value is B13AccessScope {
  return value === 'public' || value === 'chat' || value === 'post';
}

export function expectedLocalUploadPathForScope(
  scope: B13AccessScope
): '/api/v2/media' | '/api/v2/media/private' {
  return scope === 'public' ? '/api/v2/media' : '/api/v2/media/private';
}

export function buildB13UploadInitPayload(input: {
  fileName: string;
  mimeType: string;
  fileSize: number;
  sha256: string;
  accessScope: B13AccessScope;
  altText?: string | null;
  description?: string | null;
}): B13MediaUploadInitRequest {
  if (!isValidB13FileName(input.fileName)) {
    throw new Error('Invalid file name for media upload init');
  }
  if (!isValidB13MimeType(input.mimeType)) {
    throw new Error('Invalid MIME type for media upload init');
  }
  expectedB13PartCount(input.fileSize);
  if (!isValidB13Sha256(input.sha256)) {
    throw new Error('Invalid SHA-256 digest for media upload init');
  }
  if (!isValidB13AccessScope(input.accessScope)) {
    throw new Error('Invalid access scope for media upload init');
  }

  const payload: B13MediaUploadInitRequest = {
    file_name: input.fileName,
    mime_type: input.mimeType,
    file_size: input.fileSize,
    sha256: input.sha256,
    access_scope: input.accessScope
  };

  if (typeof input.altText === 'string' && input.altText.length > 0) {
    if (utf8ByteLength(input.altText) > B13_MAX_ALT_TEXT_BYTES) {
      throw new Error('Alt text exceeds 500 UTF-8 bytes');
    }
    payload.alt_text = input.altText;
  }

  if (typeof input.description === 'string' && input.description.length > 0) {
    if (utf8ByteLength(input.description) > B13_MAX_DESCRIPTION_BYTES) {
      throw new Error('Description exceeds 1000 UTF-8 bytes');
    }
    payload.description = input.description;
  }

  return payload;
}

export function parseB13UploadInitResponse(
  envelope: unknown,
  scope: B13AccessScope,
  fileSize: number
): B13MediaUploadPlan {
  if (!isPlainObject(envelope)) {
    throw new Error('Invalid upload init envelope');
  }
  if (
    !hasExactKeys(envelope, ['code', 'message', 'data', 'meta']) ||
    envelope.code !== 200 ||
    envelope.message !== 'upload initialized' ||
    envelope.meta !== null ||
    !isPlainObject(envelope.data)
  ) {
    throw new Error('Unexpected upload init envelope');
  }

  const data = envelope.data;
  if (data.mode === 'local') {
    const expectedPath = expectedLocalUploadPathForScope(scope);
    if (!hasExactKeys(data, ['mode', 'upload_path']) || data.upload_path !== expectedPath) {
      throw new Error('Upload init local path does not match access scope');
    }
    return {
      mode: 'local',
      upload_path: expectedPath
    };
  }

  if (data.mode === 's3') {
    if (!hasExactKeys(data, ['mode', 'upload_id', 'expires_at', 'part_size', 'parts'])) {
      throw new Error('Unexpected fields in S3 upload init response');
    }
    if (typeof data.upload_id !== 'string' || !isValidB13UuidV4(data.upload_id)) {
      throw new Error('Invalid upload_id in S3 upload init response');
    }
    if (typeof data.expires_at !== 'string' || Number.isNaN(Date.parse(data.expires_at))) {
      throw new Error('Invalid expires_at in S3 upload init response');
    }
    if (data.part_size !== B13_PART_SIZE) {
      throw new Error('Unsupported part_size in S3 upload init response');
    }
    const expectedParts = expectedB13PartCount(fileSize);
    if (!Array.isArray(data.parts) || data.parts.length !== expectedParts || data.parts.length > B13_MAX_PARTS) {
      throw new Error('Invalid parts count in S3 upload init response');
    }

    const parts: B13S3PartDescriptor[] = [];
    for (let i = 0; i < data.parts.length; i++) {
      const entry = data.parts[i];
      if (!isPlainObject(entry) || !hasExactKeys(entry, ['part_number', 'url'])) {
        throw new Error('Invalid part descriptor in S3 upload init response');
      }
      if (entry.part_number !== i + 1) {
        throw new Error('Out-of-order part_number in S3 upload init response');
      }
      if (typeof entry.url !== 'string' || !entry.url.trim()) {
        throw new Error('Missing signed part URL in S3 upload init response');
      }
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(entry.url);
      } catch {
        throw new Error('Malformed signed part URL in S3 upload init response');
      }
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        throw new Error('Unsupported protocol in signed part URL');
      }
      parts.push({
        part_number: entry.part_number,
        url: entry.url
      });
    }

    return {
      mode: 's3',
      upload_id: data.upload_id,
      expires_at: data.expires_at,
      part_size: B13_PART_SIZE,
      parts
    };
  }

  throw new Error('Unknown upload init mode');
}

export function buildB13UploadReceipt(
  parts: readonly B13CompletedPartReceipt[],
  expectedCount: number
): B13MediaUploadReceipt {
  if (!Number.isSafeInteger(expectedCount) || expectedCount < 1 || expectedCount > B13_MAX_PARTS) {
    throw new RangeError('Invalid expected part count');
  }
  if (parts.length !== expectedCount) {
    throw new Error('Completed part count mismatch');
  }
  const normalized: B13CompletedPartReceipt[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part || part.part_number !== i + 1) {
      throw new Error('Completed parts must be strictly ordered 1..N');
    }
    if (typeof part.etag !== 'string' || !isValidB13QuotedEtag(part.etag)) {
      throw new Error('Invalid quoted ETag in upload receipt');
    }
    normalized.push({
      part_number: part.part_number,
      etag: part.etag
    });
  }
  return { parts: normalized };
}

export function isValidMediaBlurHash(value: unknown): value is string {
  return typeof value === 'string' && value.length === 28 && BLURHASH_REGEX.test(value);
}

export function parseMediaVariants(
  raw: unknown,
  opts?: {
    thumbnailUrl?: string | null;
    publicUrl?: string;
    isPrivate?: boolean;
  }
): B13MediaVariants | null {
  if (opts?.isPrivate || !isPlainObject(raw)) {
    return null;
  }
  if (!hasExactKeys(raw, ['thumb', 'medium', 'original'])) {
    return null;
  }
  const { thumb, medium, original } = raw;
  if (
    typeof thumb !== 'string' || thumb.length === 0 ||
    typeof medium !== 'string' || medium.length === 0 ||
    typeof original !== 'string' || original.length === 0
  ) {
    return null;
  }
  if (opts?.thumbnailUrl && thumb !== opts.thumbnailUrl) {
    return null;
  }
  if (opts?.publicUrl && original !== opts.publicUrl) {
    return null;
  }
  return { thumb, medium, original };
}

export function parseB13UploadCompleteResponse(
  envelope: unknown,
  scope: B13AccessScope
): B13MediaAssetReceipt {
  if (!isPlainObject(envelope)) {
    throw new Error('Invalid upload complete envelope');
  }
  if (
    !hasExactKeys(envelope, ['code', 'message', 'data', 'meta']) ||
    envelope.code !== 200 ||
    envelope.message !== 'media uploaded' ||
    envelope.meta !== null ||
    !isPlainObject(envelope.data)
  ) {
    throw new Error('Unexpected upload complete envelope');
  }

  const asset = envelope.data as unknown as B13MediaAssetReceipt;
  if (
    !Number.isSafeInteger(asset.media_id) ||
    asset.media_id < 1 ||
    asset.status !== 'ready' ||
    typeof asset.public_url !== 'string' ||
    !asset.public_url.trim()
  ) {
    throw new Error('Invalid ready media asset receipt');
  }

  const isPrivate = scope !== 'public';
  if (isPrivate) {
    if (
      asset.public_url !== privateContentPath(asset.media_id) ||
      asset.thumbnail_url !== null ||
      asset.blurhash !== undefined ||
      asset.variants !== undefined
    ) {
      throw new Error('Private media receipt violated content-route invariants');
    }
  } else {
    if (usesContentRoute(asset.public_url)) {
      throw new Error('Public media receipt used private content route');
    }
    if (asset.blurhash !== undefined && !isValidMediaBlurHash(asset.blurhash)) {
      throw new Error('Invalid BlurHash in media receipt');
    }
    if (
      asset.variants !== undefined &&
      parseMediaVariants(asset.variants, {
        thumbnailUrl: asset.thumbnail_url,
        publicUrl: asset.public_url,
        isPrivate: false
      }) === null
    ) {
      throw new Error('Invalid media variants in media receipt');
    }
  }

  return asset;
}

export function selectB13MediaPreviewUrl(
  media: {
    originalUrl: string;
    thumbnailUrl: string;
    variants?: B13MediaVariants | null;
    privateFileName?: string;
  },
  slot: B13MediaVariantSlot,
  b13Enabled: boolean
): string {
  if (!b13Enabled || media.privateFileName !== undefined || !media.variants) {
    return slot === 'original'
      ? media.originalUrl
      : (media.thumbnailUrl || media.originalUrl);
  }
  return media.variants[slot] || media.originalUrl;
}

function decodeBase83(str: string, start: number, end: number): number {
  let value = 0;
  for (let i = start; i < end; i++) {
    const idx = B13_BLURHASH_ALPHABET.indexOf(str.charAt(i));
    if (idx < 0) return -1;
    value = value * 83 + idx;
  }
  return value;
}

function srgbToLinear(value: number): number {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function linearToSrgbByte(value: number): number {
  const clamped = Math.max(0, Math.min(1, value));
  const scaled = clamped <= 0.0031308
    ? clamped * 12.92
    : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(scaled * 255)));
}

function signPow(val: number, exp: number): number {
  return Math.sign(val) * Math.pow(Math.abs(val), exp);
}

export function decodeBlurHashRgba(
  hash: string,
  width = 32,
  height = 24
): Uint8ClampedArray | null {
  if (!isValidMediaBlurHash(hash) || width < 1 || height < 1) {
    return null;
  }
  const sizeFlag = decodeBase83(hash, 0, 1);
  if (sizeFlag < 0) return null;
  const numY = Math.floor(sizeFlag / 9) + 1;
  const numX = (sizeFlag % 9) + 1;
  if (hash.length !== 4 + 2 * numX * numY) {
    return null;
  }

  const quantisedMax = decodeBase83(hash, 1, 2);
  if (quantisedMax < 0) return null;
  const maxValue = (quantisedMax + 1) / 166;

  const colors: Array<[number, number, number]> = [];
  const dcVal = decodeBase83(hash, 2, 6);
  if (dcVal < 0) return null;
  colors.push([
    srgbToLinear(dcVal >> 16),
    srgbToLinear((dcVal >> 8) & 255),
    srgbToLinear(dcVal & 255)
  ]);

  for (let i = 1; i < numX * numY; i++) {
    const val = decodeBase83(hash, 4 + i * 2, 6 + i * 2);
    if (val < 0) return null;
    const quantR = Math.floor(val / (19 * 19));
    const quantG = Math.floor(val / 19) % 19;
    const quantB = val % 19;
    colors.push([
      signPow((quantR - 9) / 9, 2.0) * maxValue,
      signPow((quantG - 9) / 9, 2.0) * maxValue,
      signPow((quantB - 9) / 9, 2.0) * maxValue
    ]);
  }

  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let j = 0; j < numY; j++) {
        const cosY = Math.cos((Math.PI * y * j) / height);
        for (let i = 0; i < numX; i++) {
          const basis = Math.cos((Math.PI * x * i) / width) * cosY;
          const color = colors[j * numX + i]!;
          r += color[0] * basis;
          g += color[1] * basis;
          b += color[2] * basis;
        }
      }
      const offset = 4 * (y * width + x);
      pixels[offset] = linearToSrgbByte(r);
      pixels[offset + 1] = linearToSrgbByte(g);
      pixels[offset + 2] = linearToSrgbByte(b);
      pixels[offset + 3] = 255;
    }
  }
  return pixels;
}

export function redactSignedUploadUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    const q = rawUrl.indexOf('?');
    return q >= 0 ? rawUrl.slice(0, q) : rawUrl;
  }
}

export function redactUploadErrorMessage(message: string): string {
  return message
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s]*/gi, '$1?[REDACTED]')
    .replace(/X-Amz-[A-Za-z0-9-]+=[A-Za-z0-9%._~+/=-]+/gi, 'X-Amz-[REDACTED]')
    .replace(/"[^"\r\n]{1,254}"/g, '"[ETAG]"');
}

export function isRetryableB13Error(statusCode?: number, businessCode?: number): boolean {
  if (businessCode === 40901 || businessCode === 50301) return true;
  if (statusCode === 409 || statusCode === 503 || statusCode === 500 || statusCode === 502 || statusCode === 504) {
    return true;
  }
  return false;
}

export async function computeBlobSha256Hex(blob: Blob): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error('Web Crypto SHA-256 is unavailable in this environment');
  }
  const buffer = await blob.arrayBuffer();
  const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

export interface ExecuteB13MultipartUploadOptions {
  fileName: string;
  mimeType: string;
  fileSize: number;
  accessScope: B13AccessScope;
  altText?: string;
  description?: string;
  signal?: AbortSignal;
  maxPartRetries?: number;
  now?: () => number;
  onProgress?: (progress: B13UploadProgress) => void;
  computeSha256: () => Promise<string>;
  initUpload: (payload: B13MediaUploadInitRequest, signal?: AbortSignal) => Promise<B13MediaUploadPlan>;
  uploadLocal: (plan: B13LocalMediaUploadPlan, signal?: AbortSignal) => Promise<B13MediaAssetReceipt>;
  slicePart: (start: number, end: number) => Promise<Blob>;
  putS3Part: (partNumber: number, url: string, chunk: Blob, signal?: AbortSignal) => Promise<string>;
  completeUpload: (
    uploadId: string,
    receipt: B13MediaUploadReceipt,
    signal?: AbortSignal
  ) => Promise<B13MediaAssetReceipt>;
}

function readErrorStatus(error: unknown): { statusCode?: number; businessCode?: number } {
  if (!isPlainObject(error) && !(error instanceof Error)) return {};
  const record = error as { statusCode?: unknown; code?: unknown; data?: { code?: unknown } };
  return {
    statusCode: typeof record.statusCode === 'number' ? record.statusCode : undefined,
    businessCode: typeof record.data?.code === 'number'
      ? record.data.code
      : (typeof record.code === 'number' ? record.code : undefined)
  };
}

export async function executeB13MultipartUpload(
  options: ExecuteB13MultipartUploadOptions
): Promise<B13MediaAssetReceipt> {
  const mimeType = normalizeB13MimeType(options.mimeType);
  const totalParts = expectedB13PartCount(options.fileSize);
  const now = options.now ?? (() => Date.now());
  const maxPartRetries = Math.max(0, options.maxPartRetries ?? 2);

  const emit = (patch: Partial<B13UploadProgress> & { stage: B13UploadStage }) => {
    options.onProgress?.({
      fileName: options.fileName,
      completedParts: 0,
      totalParts,
      bytesSent: 0,
      totalBytes: options.fileSize,
      fraction: 0,
      ...patch
    });
  };

  let activeMode: 'local' | 's3' | undefined;
  let bytesSent = 0;
  let completedParts = 0;

  try {
    options.signal?.throwIfAborted?.();
    emit({ stage: 'hashing', fraction: 0.04 });
    const sha256 = await options.computeSha256();
    options.signal?.throwIfAborted?.();

    const initPayload = buildB13UploadInitPayload({
      fileName: options.fileName,
      mimeType,
      fileSize: options.fileSize,
      sha256,
      accessScope: options.accessScope,
      altText: options.altText,
      description: options.description
    });

    emit({ stage: 'initializing', fraction: 0.08 });
    const plan = await options.initUpload(initPayload, options.signal);
    options.signal?.throwIfAborted?.();

    if (plan.mode === 'local') {
      activeMode = 'local';
      const expectedPath = expectedLocalUploadPathForScope(options.accessScope);
      if (plan.upload_path !== expectedPath) {
        throw new Error('Local upload plan path mismatch for access scope');
      }
      emit({
        stage: 'uploading-local',
        mode: 'local',
        totalParts: 1,
        fraction: 0.5
      });
      const asset = await options.uploadLocal(plan, options.signal);
      emit({
        stage: 'completed',
        mode: 'local',
        completedParts: 1,
        totalParts: 1,
        bytesSent: options.fileSize,
        fraction: 1
      });
      return asset;
    }

    activeMode = 's3';
    const deadlineMs = Date.parse(plan.expires_at);
    const receipts: B13CompletedPartReceipt[] = [];

    for (let index = 0; index < plan.parts.length; index++) {
      options.signal?.throwIfAborted?.();
      if (Number.isFinite(deadlineMs) && now() >= deadlineMs) {
        throw new Error('Upload session expired before completion');
      }

      const part = plan.parts[index]!;
      const start = index * plan.part_size;
      const end = Math.min(options.fileSize, start + plan.part_size);
      const expectedLength = end - start;
      const chunk = await options.slicePart(start, end);
      if (chunk.size !== expectedLength) {
        throw new Error(`Part ${part.part_number} byte length mismatch`);
      }

      let etag = '';
      let lastError: unknown;
      for (let attempt = 0; attempt <= maxPartRetries; attempt++) {
        options.signal?.throwIfAborted?.();
        try {
          etag = await options.putS3Part(part.part_number, part.url, chunk, options.signal);
          if (!isValidB13QuotedEtag(etag)) {
            throw new Error(`Missing or invalid quoted ETag for part ${part.part_number}`);
          }
          lastError = undefined;
          break;
        } catch (err) {
          lastError = err;
          const { statusCode, businessCode } = readErrorStatus(err);
          const networkError = statusCode === undefined && !(err instanceof Error && err.name === 'AbortError');
          const retryable = attempt < maxPartRetries && (isRetryableB13Error(statusCode, businessCode) || networkError);
          if (!retryable) {
            throw err;
          }
        }
      }
      if (lastError !== undefined) {
        throw lastError;
      }

      receipts.push({ part_number: part.part_number, etag });
      bytesSent += expectedLength;
      completedParts = index + 1;
      emit({
        stage: 'uploading-parts',
        mode: 's3',
        completedParts,
        totalParts: plan.parts.length,
        bytesSent,
        fraction: Math.min(0.92, 0.1 + 0.82 * (bytesSent / options.fileSize))
      });
    }

    options.signal?.throwIfAborted?.();
    if (Number.isFinite(deadlineMs) && now() >= deadlineMs) {
      throw new Error('Upload session expired before finalize');
    }

    emit({
      stage: 'completing',
      mode: 's3',
      completedParts: plan.parts.length,
      totalParts: plan.parts.length,
      bytesSent: options.fileSize,
      fraction: 0.95
    });

    const receipt = buildB13UploadReceipt(receipts, plan.parts.length);
    const asset = await options.completeUpload(plan.upload_id, receipt, options.signal);

    emit({
      stage: 'completed',
      mode: 's3',
      completedParts: plan.parts.length,
      totalParts: plan.parts.length,
      bytesSent: options.fileSize,
      fraction: 1
    });

    return asset;
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    const { statusCode, businessCode } = readErrorStatus(error);
    emit({
      stage: 'failed',
      mode: activeMode,
      completedParts,
      totalParts,
      bytesSent,
      fraction: options.fileSize > 0 ? bytesSent / options.fileSize : 0,
      errorMessage: redactUploadErrorMessage(rawMsg),
      retryable: isRetryableB13Error(statusCode, businessCode)
    });
    throw error;
  }
}
