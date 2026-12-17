/**
 * 私密媒体受保护内容路由构造与识别工具。
 * 职责：统一生成 `/api/v2/media/:id/content` 鉴权访问路径，并识别给定 URL 是否指向该受控媒体路由，
 * 供前端决定走带凭证拉流保存还是按公开外链直接渲染。
 */

/** 为合法正安全整数媒体 ID 构造私密媒体内容接口路径，非法 ID 返回 `null`。 */
export function privateMediaContentPath(mediaId: number): string | null {
  return Number.isSafeInteger(mediaId) && mediaId > 0
    ? `/api/v2/media/${mediaId}/content`
    : null;
}

/** 校验给定 `url` 是否严格匹配指定 `mediaId` 对应的私密媒体内容路径。 */
export function isPrivateMediaContent(mediaId: number, url: string | null | undefined): boolean {
  const path = privateMediaContentPath(mediaId);
  return path !== null && url === path;
}

/**
 * 判断任意相对或绝对 URL 是否指向受保护的 `/api/v2/media/` 路由前缀。
 * 使用占位虚拟域解析相对路径，并对原始 `pathname` 与 URL 解码后的路径双重检测，防止百分号编码绕过判断。
 */
export function usesMediaContentRoute(value: string): boolean {
  try {
    const path = new URL(value, 'https://storage.invalid/').pathname;
    return path.startsWith('/api/v2/media/') ||
      decodeURIComponent(path).startsWith('/api/v2/media/');
  } catch {
    return false;
  }
}
