import type { useRouter } from '#app';

const MODERATION_TABS = [
  '/moderation/content',
  '/moderation/users',
  '/moderation/reports',
  '/moderation/settings',
  '/moderation/ai',
];

const GROUPS_TABS = [
  '/groups/discover',
  '/groups/my',
  '/groups/posts',
  '/groups/invites',
];

const ACCOUNT_TABS = [
  '/account/overview',
  '/account/profile',
  '/account/settings',
  '/account/ai-provider',
  '/account/posts',
  '/account/likes',
  '/account/bookmarks',
  '/account/appearance',
  '/account/security',
  '/account/active',
  '/account/billing',
  '/account/pro',
  '/account/statements',
];

function normalizeRoute(path: string): string {
  return path.replace(/^\/(?:en|zh)(?=\/|$)/, '').replace(/\/$/, '') || '/';
}

function listDirection(list: readonly string[], from: string, to: string): 'forward' | 'back' | null {
  const a = list.findIndex(prefix => from === prefix || from.startsWith(`${prefix}/`));
  const b = list.findIndex(prefix => to === prefix || to.startsWith(`${prefix}/`));
  if (a < 0 || b < 0 || a === b) return null;
  return b > a ? 'forward' : 'back';
}

function tabIndex(path: string) {
  const local = path.replace(/^\/(?:en|zh)(?=\/|$)/, '').replace(/\/$/, '');
  if (!local) return 0;
  if (local === '/groups/discover') return 1;
  if (/^\/user\/[^/]+\/notifications$/.test(local)) return 2;
  if (local === '/chat') return 3;
  if (local === '/account/overview' || /^\/user\/[^/]+\/profile$/.test(local)) return 4;
  return -1;
}

export function tabDirection(from: string, to: string) {
  const normFrom = normalizeRoute(from);
  const normTo = normalizeRoute(to);
  const modDir = listDirection(MODERATION_TABS, normFrom, normTo);
  if (modDir) return modDir;
  const grpDir = listDirection(GROUPS_TABS, normFrom, normTo);
  if (grpDir) return grpDir;
  const acctDir = listDirection(ACCOUNT_TABS, normFrom, normTo);
  if (acctDir) return acctDir;
  const a = tabIndex(from), b = tabIndex(to);
  return a < 0 || b < 0 || a === b ? 'fade' : b > a ? 'forward' : 'back';
}

export function useTabTransitionDirection(router: ReturnType<typeof useRouter>) {
  const before = router.beforeEach(to => {
    if (typeof document.startViewTransition === 'function' || matchMedia('(prefers-reduced-motion: reduce)').matches) {
      to.meta.pageTransition = false;
      to.meta.layoutTransition = false;
    }
  });
  const after = router.afterEach((to, from, failure) => {
    if (!failure) document.documentElement.dataset.tabDirection = tabDirection(from.path, to.path);
  });
  return () => { before(); after(); };
}
