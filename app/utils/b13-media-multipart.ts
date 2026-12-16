/**
 * B1.3 媒体分片上传、契约校验、BlurHash 客户端解码及错误脱敏工具集。
 * 核心流程：计算 SHA-256 -> 初始化上传计划（自动适配本地直传或 S3 预签名分片）-> 分片上传与有限重试 -> 提交完成回执。
 * 安全不变量：私有域（chat/post）媒体必须走受鉴权内容路由且禁止暴露变体/BlurHash；日志与错误回调必须脱敏签名 URL 与 ETag。
 */

/** S3 分片上传固定分片大小：8 MiB。 */
export const B13_PART_SIZE = 8388608;
/** 单文件最大允许体积：500 MiB。 */
export const B13_MAX_FILE_SIZE = 524288000;
/** 最大分片数上限（ceil(500 MiB / 8 MiB) = 63）。 */
export const B13_MAX_PARTS = 63;
/** 文件名 UTF-8 字节上限。 */
export const B13_MAX_FILE_NAME_BYTES = 255;
/** 替代文本（alt_text）UTF-8 字节上限。 */
export const B13_MAX_ALT_TEXT_BYTES = 500;
/** 媒体描述（description）UTF-8 字节上限。 */
export const B13_MAX_DESCRIPTION_BYTES = 1000;

/** BlurHash 标准 Base83 编码字符表（索引 0~82 对应数值）。 */
export const B13_BLURHASH_ALPHABET =
  '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';

/** B1.3 固定 4x3 分量（总长 28 字符、首字符 'L'）的 BlurHash 格式校验正则。 */
const BLURHASH_REGEX = /^L[0-9A-Za-z#$%*+,.:;=?@[\]^_{|}~-]{27}$/;
/** 安全文件名正则：禁止 '.'/'..'、路径分隔符与 ASCII 控制字符。 */
const FILENAME_REGEX = /^(?!\.{1,2}$)[^/\\\x00-\x1F\x7F]+$/;
const MIME_TYPE_REGEX = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;
const SHA256_REGEX = /^[0-9a-f]{64}$/;
const UUID_V4_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** S3 要求分片完成回执中的 ETag 必须为合法双引号包裹且不含换行。 */
const QUOTED_ETAG_REGEX = /^"[^"\r\n]+"$/;

const utf8Encoder = new TextEncoder();

/** 媒体访问权限域：`public` 为公开媒体，`chat`/`post` 为受鉴权私有媒体。 */
export type B13AccessScope = 'public' | 'chat' | 'post';
/** B1.3 支持的图片派生变体槽位。 */
export type B13MediaVariantSlot = 'thumb' | 'medium' | 'original';
/** 上传状态机生命周期阶段。 */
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

/** 媒体上传初始化计划联合类型：由后端根据存储配置下发本地直传或 S3 分片直传方案。 */
export type B13MediaUploadPlan = B13LocalMediaUploadPlan | B13S3MediaUploadPlan;

/** 单个分片上传完成后记录的分片号与带引号 ETag。 */
export interface B13CompletedPartReceipt {
  part_number: number;
  etag: string;
}

/** 提交至后端合并 S3 分片的完成回执载荷。 */
export interface B13MediaUploadReceipt {
  parts: B13CompletedPartReceipt[];
}

/** 向上层 UI 回调上报的上传进度快照。 */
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

/** 判断是否为非数组普通对象。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 严格检查对象的自身键集合是否与预期白名单完全一致（既无缺键也无多余字段）。 */
function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(record);
  return actual.length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(record, key));
}

/** 构造受鉴权私有媒体的规范内容访问路径。 */
function privateContentPath(mediaId: number): string | null {
  return Number.isSafeInteger(mediaId) && mediaId > 0
    ? `/api/v2/media/${mediaId}/content`
    : null;
}

/** 判断 URL（含百分号编码解码后）是否指向后端私有媒体接口路由 `/api/v2/media/`。 */
function usesContentRoute(value: string): boolean {
  try {
    const pathname = new URL(value, 'https://storage.invalid/').pathname;
    return pathname.startsWith('/api/v2/media/') ||
      decodeURIComponent(pathname).startsWith('/api/v2/media/');
  } catch {
    return false;
  }
}

/** 计算字符串经 UTF-8 编码后的实际字节长度。 */
export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

/** 提取并规范化主 MIME 类型（去除 `;charset=...` 等参数）；不合法时回退为 `application/octet-stream`。 */
export function normalizeB13MimeType(raw: string | null | undefined): string {
  const base = (raw ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  return isValidB13MimeType(base) ? base : 'application/octet-stream';
}

/** 校验文件名满足长度、UTF-8 字节上限与安全字符约束。 */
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

/** 根据文件字节数计算预期分片总数；文件大小越界或非安全正整数时抛出 RangeError。 */
export function expectedB13PartCount(fileSize: number): number {
  if (!Number.isSafeInteger(fileSize) || fileSize < 1 || fileSize > B13_MAX_FILE_SIZE) {
    throw new RangeError(`Invalid B1.3 file size: ${fileSize}`);
  }
  return Math.ceil(fileSize / B13_PART_SIZE);
}

/** 类型守卫：校验访问权限域是否属于受支持的 B1.3 枚举值。 */
export function isValidB13AccessScope(value: unknown): value is B13AccessScope {
  return value === 'public' || value === 'chat' || value === 'post';
}

/** 按访问权限域映射本地存储模式对应的上传端点（公开走 `/api/v2/media`，私有走 `/api/v2/media/private`）。 */
export function expectedLocalUploadPathForScope(
  scope: B13AccessScope
): '/api/v2/media' | '/api/v2/media/private' {
  return scope === 'public' ? '/api/v2/media' : '/api/v2/media/private';
}

/**
 * 校验并构造媒体上传初始化请求体。
 * 强制校验文件名、MIME、文件体积、SHA-256 摘要及访问域，并在可选 `altText`/`description` 非空时校验 UTF-8 字节上限。
 */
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

/**
 * 严格解析并验证上传初始化响应信封。
 * 同时核对信封键集合、本地模式与 `scope` 的路径一致性，或 S3 模式的 UUID v4 `upload_id`、
 * 过期时间、8 MiB 分片规格及 1..N 连续有序的 HTTP(S) 预签名 URL，任何契约偏差均直接抛错。
 */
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
  // 本地直传模式：校验服务端下发的 upload_path 严格匹配本次请求的公开/私有权限域。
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

  // S3 预签名分片直传模式：校验所有分片描述符的完整性、序号连续性与 URL 协议安全性。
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

/**
 * 校验并标准化已完成分片的回执列表。
 * 强制要求分片总数等于 `expectedCount`、分片序号严格按 `1..N` 递增且每个 ETag 为合法带引号字符串。
 */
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

/** 类型守卫：校验是否为符合 B1.3 规格的 28 字符 BlurHash 字符串。 */
export function isValidMediaBlurHash(value: unknown): value is string {
  return typeof value === 'string' && value.length === 28 && BLURHASH_REGEX.test(value);
}

/**
 * 校验并提取公开媒体的多规格变体对象（`thumb`/`medium`/`original`）。
 * 私有媒体一律返回 null；若传入了 `thumbnailUrl`/`publicUrl`，还会校验 `thumb`/`original` 与之一致。
 */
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

/**
 * 严格校验上传完成接口返回的媒体资产信封与权限域安全不变量。
 * - 私有域（`chat`/`post`）：`public_url` 必须等于 `/api/v2/media/{id}/content`，且不得泄露 `thumbnail_url`、`blurhash` 或 `variants`；
 * - 公开域（`public`）：禁止使用私有内容路由，且若附带 `blurhash` 或 `variants` 则必须通过格式与一致性校验。
 */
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

  // 公开与私有媒体的出站字段约束互斥，防止私有资源意外暴露直链或派生公开图。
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

/**
 * 按特性开关、隐私标记与目标槽位选择最终展示的媒体预览 URL。
 * 当 B1.3 未开启、属于私有媒体或无多规格变体时，回退至传统的 `originalUrl` / `thumbnailUrl`。
 */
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

/** 将 BlurHash 指定切片按 Base83 解码为非负整数；含非法字符返回 -1。 */
function decodeBase83(str: string, start: number, end: number): number {
  let value = 0;
  for (let i = start; i < end; i++) {
    const idx = B13_BLURHASH_ALPHABET.indexOf(str.charAt(i));
    if (idx < 0) return -1;
    value = value * 83 + idx;
  }
  return value;
}

/** sRGB 8 位通道值转线性光强空间 [0, 1]（用于 BlurHash DC 分量解码）。 */
function srgbToLinear(value: number): number {
  const v = value / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

/** 线性光强值裁剪并反伽马编码为 sRGB 整数像素通道 [0, 255]。 */
function linearToSrgbByte(value: number): number {
  const clamped = Math.max(0, Math.min(1, value));
  const scaled = clamped <= 0.0031308
    ? clamped * 12.92
    : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.max(0, Math.min(255, Math.round(scaled * 255)));
}

/** 带符号幂函数（`sign(val) * |val|^exp`），用于还原 BlurHash AC 分量非线性量化值。 */
function signPow(val: number, exp: number): number {
  return Math.sign(val) * Math.pow(Math.abs(val), exp);
}

/**
 * 纯前端 BlurHash 解码器：将 28 字符 BlurHash 还原为 `width * height * 4` 的 RGBA 像素缓冲区。
 * 算法步骤：解析分量网格维度 (numX, numY) 与最大 AC 振幅 -> 解码 1 个 DC 均值色与若干 AC 频域系数 ->
 * 对每个输出像素执行二维离散余弦逆变换（2D IDCT）并从线性空间映射回 sRGB。非法哈希返回 null。
 */
export function decodeBlurHashRgba(
  hash: string,
  width = 32,
  height = 24
): Uint8ClampedArray | null {
  if (!isValidMediaBlurHash(hash) || width < 1 || height < 1) {
    return null;
  }
  // 第 0 位编码横向/纵向 DCT 分量个数，验证哈希总长度与分量数一致。
  const sizeFlag = decodeBase83(hash, 0, 1);
  if (sizeFlag < 0) return null;
  const numY = Math.floor(sizeFlag / 9) + 1;
  const numX = (sizeFlag % 9) + 1;
  if (hash.length !== 4 + 2 * numX * numY) {
    return null;
  }

  // 第 1 位编码所有 AC 分量的最大幅值缩放因子。
  const quantisedMax = decodeBase83(hash, 1, 2);
  if (quantisedMax < 0) return null;
  const maxValue = (quantisedMax + 1) / 166;

  // 第 2~5 位编码 DC 平均色（24-bit RGB），转换到线性色彩空间。
  const colors: Array<[number, number, number]> = [];
  const dcVal = decodeBase83(hash, 2, 6);
  if (dcVal < 0) return null;
  colors.push([
    srgbToLinear(dcVal >> 16),
    srgbToLinear((dcVal >> 8) & 255),
    srgbToLinear(dcVal & 255)
  ]);

  // 后续每 2 位编码一个 AC 频域系数的 19×19×19 量化 RGB 三元组。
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

  // 按像素执行二维余弦基叠加（IDCT）并写入不透明 RGBA 字节流。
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

/** 剥离预签名上传 URL 的查询串，仅保留 `origin + pathname` 以便安全记录日志。 */
export function redactSignedUploadUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    const q = rawUrl.indexOf('?');
    return q >= 0 ? rawUrl.slice(0, q) : rawUrl;
  }
}

/** 脱敏上传错误消息：隐藏 URL 查询参数、AWS `X-Amz-*` 签名字段与双引号 ETag，防止凭证泄露到日志或 UI。 */
export function redactUploadErrorMessage(message: string): string {
  return message
    .replace(/(https?:\/\/[^\s?#]+)\?[^\s]*/gi, '$1?[REDACTED]')
    .replace(/X-Amz-[A-Za-z0-9-]+=[A-Za-z0-9%._~+/=-]+/gi, 'X-Amz-[REDACTED]')
    .replace(/"[^"\r\n]{1,254}"/g, '"[ETAG]"');
}

/** 判断 HTTP 状态码或业务错误码是否属于瞬态冲突/服务端过载等可重试错误（如 409/5xx、40901/50301）。 */
export function isRetryableB13Error(statusCode?: number, businessCode?: number): boolean {
  if (businessCode === 40901 || businessCode === 50301) return true;
  if (statusCode === 409 || statusCode === 503 || statusCode === 500 || statusCode === 502 || statusCode === 504) {
    return true;
  }
  return false;
}

/** 使用浏览器原生 Web Crypto API 计算 Blob 内容的 64 位小写十六进制 SHA-256 摘要。 */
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

/** `executeB13MultipartUpload` 的依赖注入选项，将加密、切片与网络传输抽象为回调以支持跨环境与单元测试。 */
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

/** 从各类 Error / fetch 异常对象中兼容提取 HTTP 状态码与后端业务码。 */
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

/**
 * B1.3 媒体上传主控状态机：
 * 1. 计算文件 SHA-256 并向后端申请上传计划；
 * 2. 若返回 `local` 模式，核对路径与权限域后执行单请求直传；
 * 3. 若返回 `s3` 模式，按序切片上传各分片（每次前检查 `AbortSignal` 与会话过期时间，对瞬态网络/服务端错误执行最多 `maxPartRetries` 次重试），
 *    最后构造有序回执调用 `completeUpload` 合并资产；
 * 4. 任意步骤失败时均会向 `onProgress` 发送经脱敏的 `failed` 事件并原样重抛错误。
 */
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
    // 阶段 1：计算文件摘要并初始化上传计划。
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

    // 分支 A：本地存储模式，校验路径后一次性直传。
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

    // 分支 B：S3 预签名分片直传，逐片校验截止时间、切片字节数与响应 ETag。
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

      // 单片上传重试循环：仅对无 HTTP 状态码的非中止网络异常或可重试状态码重试。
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
      // 将分片传输进度映射在 [0.10, 0.92] 区间，为后续 finalize 留出进度余量。
      emit({
        stage: 'uploading-parts',
        mode: 's3',
        completedParts,
        totalParts: plan.parts.length,
        bytesSent,
        fraction: Math.min(0.92, 0.1 + 0.82 * (bytesSent / options.fileSize))
      });
    }

    // 所有分片上传完成后再次校验中止与过期状态，再向后端提交合并回执。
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
    // 对错误消息执行脱敏后再触发 failed 回调，避免预签名参数暴露到 UI 或遥测日志。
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
