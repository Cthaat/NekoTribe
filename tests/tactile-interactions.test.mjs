import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { interpolateTabRect, predictTargetTab } from '../app/composables/useTabScrub.ts';
import { reorderArray } from '../app/composables/useDragReorder.ts';
import { tabDirection } from '../app/composables/useTabTransitionDirection.ts';
import {
  buildThemeRippleSpec,
  computeRippleGeometry,
  nextToggledTheme,
  resolveThemeDark,
} from '../app/composables/useThemeTransition.ts';
import {
  isAccountGroupExtraRoute,
  isSidebarItemActive,
  isTweetDetailPath,
  normalizeSidebarPath,
} from '../app/utils/sidebar-nav.ts';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

test('interpolateTabRect smoothly interpolates variable-width tabs and damps edges', () => {
  const rects = [
    { left: 0, width: 60 },
    { left: 84, width: 100 },
    { left: 208, width: 80 },
  ];

  // Center of tab 0 -> exact match
  assert.deepEqual(interpolateTabRect(rects, 30, false), {
    left: 0,
    width: 60,
    nearestIndex: 0,
  });

  // Midpoint between center 0 (30) and center 1 (134) = 82
  const mid = interpolateTabRect(rects, 82, false);
  assert.equal(mid.left, 42);
  assert.equal(mid.width, 80);
  assert.equal(mid.nearestIndex, 1);

  // Leading edge rubber-band damping
  const beforeStart = interpolateTabRect(rects, -30, false);
  assert.ok(beforeStart.left < 0 && beforeStart.left > -15);
  assert.equal(beforeStart.width, 60);
  assert.equal(beforeStart.nearestIndex, 0);

  // Trailing edge clamping under reduced motion
  const afterEndReduced = interpolateTabRect(rects, 360, true);
  assert.equal(afterEndReduced.left, 208);
  assert.equal(afterEndReduced.width, 80);
  assert.equal(afterEndReduced.nearestIndex, 2);
});

test('predictTargetTab projects velocity and skips disabled tabs', () => {
  const rects = [
    { left: 0, width: 80 },
    { left: 96, width: 80 },
    { left: 192, width: 80 },
  ];

  // Slow release stays on nearest enabled tab
  assert.equal(predictTargetTab(rects, 50, 0, [0, 1, 2]), 0);

  // Strong rightward flick predicts tab 2 from tab 1
  assert.equal(predictTargetTab(rects, 130, 1.5, [0, 1, 2]), 2);

  // Disabled middle tab 1 is skipped cleanly
  assert.equal(predictTargetTab(rects, 135, 0.2, [0, 2]), 2);
});

test('reorderArray moves items immutably and guards out-of-bounds indices', () => {
  const original = ['a', 'b', 'c', 'd'];

  assert.deepEqual(reorderArray(original, 0, 2), ['b', 'c', 'a', 'd']);
  assert.deepEqual(reorderArray(original, 3, 1), ['a', 'd', 'b', 'c']);
  assert.deepEqual(reorderArray(original, 1, 1), ['a', 'b', 'c', 'd']);
  assert.deepEqual(reorderArray(original, -1, 2), ['a', 'b', 'c', 'd']);
  assert.deepEqual(reorderArray(original, 0, 9), ['a', 'b', 'c', 'd']);
  // Original remains mutated-free
  assert.deepEqual(original, ['a', 'b', 'c', 'd']);
});

test('tabDirection detects intra-section directions for moderation, groups, and account routes', () => {
  assert.equal(tabDirection('/zh/moderation/content', '/zh/moderation/reports'), 'forward');
  assert.equal(tabDirection('/zh/moderation/ai', '/zh/moderation/users'), 'back');
  assert.equal(tabDirection('/en/groups/discover', '/en/groups/invites'), 'forward');
  assert.equal(tabDirection('/en/groups/posts', '/en/groups/my'), 'back');
  assert.equal(tabDirection('/zh/account/overview', '/zh/account/security'), 'forward');
  assert.equal(tabDirection('/en/account/billing', '/en/account/settings'), 'back');
});

test('all upgraded navigation views use unified TabsList and eliminate legacy dashed/unbordered boxes', () => {
  for (const path of [
    'app/pages/chat.vue',
    'app/components/Mail.vue',
    'app/pages/ai/knowledge.vue',
    'app/pages/groups/discover.vue',
    'app/components/AccountVisibilitySettings.vue',
    'app/components/b21/BookmarkCollectionsBar.vue',
  ]) {
    const src = read(path);
    assert.match(src, /<TabsList\b/, `${path} should use TabsList for hover/scrub continuity`);
    assert.doesNotMatch(src, /role="tablist"/, `${path} should not hand-roll role="tablist"`);
  }

  for (const path of [
    'app/components/AccountPostCollection.vue',
    'app/components/ChatRoom.vue',
    'app/components/GroupDetailModal.vue',
    'app/components/GroupManageModal.vue',
    'app/components/OverAllPanel.vue',
    'app/pages/account/active.vue',
    'app/pages/account/posts.vue',
    'app/pages/account/statements.vue',
    'app/pages/chat.vue',
    'app/pages/tweet/[type]/[user].vue',
  ]) {
    assert.doesNotMatch(read(path), /border-dashed/, `${path} should not render border-dashed boxes`);
  }

  for (const path of [
    'app/components/MailList.vue',
    'app/components/ModerationCard.vue',
    'app/pages/account/overview.vue',
  ]) {
    assert.doesNotMatch(read(path), /shadow-\[0_1px_3px/, `${path} should use var(--card-surface-shadow)`);
  }
});

test('sidebar-nav helpers separate home vs trending and match my_tweets across userId hydration', () => {
  assert.equal(normalizeSidebarPath('/zh'), '/');
  assert.equal(normalizeSidebarPath('/en/tweet/my_tweets/7/'), '/tweet/my_tweets/7');

  assert.equal(isSidebarItemActive('/zh', null, { path: '/', feed: 'default' }), true);
  assert.equal(isSidebarItemActive('/zh', null, { path: '/', feed: 'trending' }), false);
  assert.equal(isSidebarItemActive('/zh', 'recommended', { path: '/', feed: 'default' }), true);
  assert.equal(isSidebarItemActive('/zh', 'trending', { path: '/', feed: 'default' }), false);
  assert.equal(isSidebarItemActive('/zh', 'trending', { path: '/', feed: 'trending' }), true);

  assert.equal(isSidebarItemActive('/zh/discover', null, { path: '/discover' }), true);
  assert.equal(isSidebarItemActive('/zh/discover', null, { path: '/', feed: 'default' }), false);

  assert.equal(
    isSidebarItemActive('/zh/tweet/my_tweets/42', null, {
      path: '/tweet/my_tweets/',
      prefix: '/tweet/my_tweets/',
    }),
    true
  );
  assert.equal(isTweetDetailPath('/zh/tweet/100000'), true);
  assert.equal(isTweetDetailPath('/zh/tweet/my_tweets/42'), false);

  assert.equal(isAccountGroupExtraRoute('/zh/account/ai-provider'), false);
  assert.equal(isAccountGroupExtraRoute('/zh/account/bookmarks'), false);
  assert.equal(isAccountGroupExtraRoute('/zh/account/posts'), false);
  assert.equal(isAccountGroupExtraRoute('/zh/account/overview'), true);
  assert.equal(isAccountGroupExtraRoute('/en/account/active'), true);
  assert.equal(isAccountGroupExtraRoute('/zh/discover'), false);
});

test('theme transition helpers resolve mode, toggle polarity, and compute farthest-corner ripple radius', () => {
  assert.equal(resolveThemeDark('light', true), false);
  assert.equal(resolveThemeDark('dark', false), true);
  assert.equal(resolveThemeDark('system', true), true);
  assert.equal(resolveThemeDark('system', false), false);
  assert.equal(nextToggledTheme(true), 'light');
  assert.equal(nextToggledTheme(false), 'dark');

  const geom = computeRippleGeometry(
    { x: 1000, y: 20 },
    { width: 1280, height: 800 }
  );
  assert.equal(geom.x, 1000);
  assert.equal(geom.y, 20);
  assert.ok(Math.abs(geom.endRadius - Math.hypot(1000, 780)) < 1e-9);

  const toLight = buildThemeRippleSpec(false, { x: 1000, y: 20 }, { width: 1280, height: 800 });
  assert.equal(toLight.direction, 'to-light');
  assert.equal(toLight.pseudoElement, '::view-transition-new(root)');
  assert.equal(toLight.clipPath[0], 'circle(0px at 1000px 20px)');
  assert.equal(toLight.clipPath[1], `circle(${geom.endRadius}px at 1000px 20px)`);

  const toDark = buildThemeRippleSpec(true, { x: 1000, y: 20 }, { width: 1280, height: 800 });
  assert.equal(toDark.direction, 'to-dark');
  assert.equal(toDark.pseudoElement, '::view-transition-old(root)');
  assert.equal(toDark.clipPath[0], `circle(${geom.endRadius}px at 1000px 20px)`);
  assert.equal(toDark.clipPath[1], 'circle(0px at 1000px 20px)');
});

test('AppSidebar routes 推文 to my_tweets and ColorModeIcon uses one-click circular View Transition', () => {
  const sidebar = read('app/components/AppSidebar.vue');
  assert.doesNotMatch(sidebar, /\/tweet\/home\/\$\{/);
  assert.match(sidebar, /\/tweet\/my_tweets\/\$\{/);
  assert.match(sidebar, /isSidebarItemActive/);
  assert.match(sidebar, /isTweetDetailPath/);
  assert.match(sidebar, /isAccountGroupExtraRoute/);
  assert.equal(sidebar.match(/url:\s*['"]account-ai-provider['"]/g)?.length ?? 0, 1);
  assert.equal(sidebar.match(/url:\s*['"]\/account\/bookmarks['"]/g)?.length ?? 0, 1);
  assert.equal(sidebar.match(/url:\s*['"]account-bookmarks['"]/g)?.length ?? 0, 0);

  const toggle = read('app/components/ColorModeIcon.vue');
  assert.match(toggle, /toggleThemeWithTransition/);
  assert.match(toggle, /data-theme-toggle/);
  assert.match(toggle, /data-theme-icon/);
  assert.doesNotMatch(toggle, /DropdownMenu/);

  const css = read('app/assets/css/tailwind.css');
  assert.match(css, /html\[data-theme-transition='to-light'\]::view-transition-new\(root\)/);
  assert.match(css, /html\[data-theme-transition='to-dark'\]::view-transition-old\(root\)/);
});

test('all static i18n keys referenced in app/ exist in both zh.json and en.json and account.vue drops dead account-analytics', () => {
  const accountPage = read('app/pages/account.vue');
  assert.doesNotMatch(accountPage, /account-analytics|account\.analytics\.title/);

  const flatten = (obj, prefix = '') =>
    Object.entries(obj).flatMap(([k, v]) =>
      v && typeof v === 'object' ? flatten(v, prefix ? `${prefix}.${k}` : k) : [prefix ? `${prefix}.${k}` : k]
    );
  const zhKeys = new Set(flatten(JSON.parse(read('i18n/locales/zh.json'))));
  const enKeys = new Set(flatten(JSON.parse(read('i18n/locales/en.json'))));

  const walk = dir =>
    readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return /\.(vue|ts|js)$/.test(entry.name) ? [full] : [];
    });

  const rootDir = fileURLToPath(new URL('../', import.meta.url));
  const appDir = path.join(rootDir, 'app');
  const keyPattern = /(?:\bt\(|labelKey:\s*|titleKey:\s*)['"]([a-zA-Z0-9_]+(?:\.[a-zA-Z0-9_]+)+)['"]/g;
  const missing = [];

  for (const file of walk(appDir)) {
    const src = readFileSync(file, 'utf8');
    for (const match of src.matchAll(keyPattern)) {
      const key = match[1];
      if (!zhKeys.has(key) || !enKeys.has(key)) {
        missing.push(`${key} (${path.relative(rootDir, file)})`);
      }
    }
  }

  assert.deepEqual(missing, []);
});
