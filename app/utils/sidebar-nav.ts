export interface SidebarMatchRule {
  path: string;
  feed?: 'default' | 'trending';
  prefix?: string;
}

const LOCALE_PREFIX_RE = /^\/(?:zh|en)(?=\/|$)/;

/**
 * 去掉语言前缀与末尾多余斜杠，保留根路径 `'/'`。
 */
export function normalizeSidebarPath(path: string): string {
  const cleanPath = (path || '/').split('?')[0]?.split('#')[0] ?? '/';
  const withoutLocale = cleanPath.replace(LOCALE_PREFIX_RE, '') || '/';
  if (withoutLocale.length > 1 && withoutLocale.endsWith('/')) {
    return withoutLocale.slice(0, -1);
  }
  return withoutLocale;
}

/**
 * 判断侧栏子项在当前路由与 `feed` 查询参数下是否处于激活状态。
 */
export function isSidebarItemActive(
  currentPath: string,
  currentFeed: string | null | undefined,
  rule: SidebarMatchRule
): boolean {
  const normalizedCurrent = normalizeSidebarPath(currentPath);

  if (rule.prefix) {
    return normalizedCurrent.startsWith(rule.prefix);
  }

  if (rule.feed === 'trending') {
    return normalizedCurrent === '/' && currentFeed === 'trending';
  }

  if (rule.feed === 'default') {
    return normalizedCurrent === '/' && currentFeed !== 'trending';
  }

  return normalizedCurrent === normalizeSidebarPath(rule.path);
}

/**
 * 帖子详情页（`/tweet/:id`）归属于“推文”分组。
 */
export function isTweetDetailPath(currentPath: string): boolean {
  return /^\/tweet\/\d+$/.test(normalizeSidebarPath(currentPath));
}

const ACCOUNT_ROUTES_OWNED_BY_OTHER_GROUPS = [
  '/account/posts',
  '/account/bookmarks',
  '/account/ai-provider',
] as const;

/**
 * 仅由“账户”分组归属的子路由（排除归属“推文”和“AI”的账户页）。
 */
export function isAccountGroupExtraRoute(currentPath: string): boolean {
  const normalized = normalizeSidebarPath(currentPath);
  if (!normalized.startsWith('/account/')) return false;
  return !ACCOUNT_ROUTES_OWNED_BY_OTHER_GROUPS.some(
    prefix => normalized === prefix || normalized.startsWith(`${prefix}/`)
  );
}
