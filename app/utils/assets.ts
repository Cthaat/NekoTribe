/**
 * 静态资源、公开媒体及用户头像 URL 规范化工具。
 * 统一处理空值/默认头像兜底、历史 `/upload(s)/` 前缀迁移至 `/storage/` 以及存储基址拼接，
 * 同时避免误改绝对外链、协议相对 URL（`//...`）和受鉴权保护的 `/api/` 接口路径。
 */
import { joinStorageBaseUrl } from './apiBase';

/** 公开静态存储资源的标准路径前缀。 */
const STORAGE_PUBLIC_BASE = '/storage';
/** 缺省头像的统一存储相对路径。 */
const DEFAULT_AVATAR_PATH = `${STORAGE_PUBLIC_BASE}/default-avatar.png`;

/**
 * 内部资源地址解析器：
 * - 空串或默认头像别名统一回退至 `DEFAULT_AVATAR_PATH`；
 * - 兼容历史 `/upload/`、`/uploads/` 前缀并重写为 `/storage/`；
 * - 仅对 `/storage/` 路径，或在 `publicMedia` 模式下对非 `/api/` 的合法根相对路径拼接存储基址。
 */
function resolveAssetUrl(url: string, publicMedia: boolean): string {
  const trimmed = url.trim();
  if (
    !trimmed ||
    trimmed === '/default-avatar.png' ||
    trimmed === 'default-avatar.png'
  ) {
    return joinStorageBaseUrl(DEFAULT_AVATAR_PATH);
  }

  const path = trimmed.replace(/^\/uploads?\/+/, `${STORAGE_PUBLIC_BASE}/`);
  // 排除以 "//" 或 "/\" 开头的协议相对/反斜杠路径及 "/api/" 后端受保护路由，防止误拼存储域名。
  if (path.startsWith(`${STORAGE_PUBLIC_BASE}/`) ||
      (publicMedia && /^\/(?![/\\])/.test(path) && !path.startsWith('/api/'))) {
    return joinStorageBaseUrl(path);
  }

  return trimmed;
}

/** 规范化通用静态资源 URL（仅重写 `/upload(s)/` 与 `/storage/` 路径，保留其余路径原样）。 */
export function normalizeAssetUrl(url: string): string {
  return resolveAssetUrl(url, false);
}

// URLs in public media fields can use a backend-specific root-relative prefix.
/** 规范化公开媒体字段 URL，支持将后端自定义根相对前缀一并拼接至存储基址。 */
export function normalizePublicMediaUrl(url: string): string {
  return resolveAssetUrl(url, true);
}

/** 规范化可空媒体 URL；入参为空值时返回 null 而非默认头像。 */
export function normalizeNullableAssetUrl(
  url: string | null | undefined
): string | null {
  return url ? normalizePublicMediaUrl(url) : null;
}

/** 规范化用户头像 URL；空值或未设置时统一回退到默认头像完整地址。 */
export function normalizeAvatarUrl(
  url: string | null | undefined
): string {
  return normalizePublicMediaUrl(url ?? '');
}
