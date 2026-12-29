import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { r10Transitions } from '../scripts/lib/r10-transition.mjs';

const nuxtRoot = fileURLToPath(new URL('../', import.meta.url));
const repoRoot = resolve(nuxtRoot, '..');

const built = await build({
  stdin: {
    contents: `
      export {
        parseFeedbackSubmission,
        mapFeedbackRow,
        MY_FEEDBACK_LIST_SQL,
        MY_FEEDBACK_COUNT_SQL
      } from './server/services/v2/user-feedback.ts';
      export {
        B31_ORACLE_SQL,
        mapUserListRow,
        mapThreadPostRow,
        mapNotificationPrefsRow,
        mapPushSubscriptionRow,
        mapExportJobRow
      } from './server/services/b31/oracle-store.ts';
    `,
    resolveDir: nuxtRoot,
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  plugins: [
    {
      name: 'stub-oracledb',
      setup(b) {
        b.onResolve({ filter: /^oracledb$/ }, () => ({ path: 'oracledb', namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export default { OUT_FORMAT_OBJECT: 4002, DB_TYPE_CLOB: 2017, STRING: 2001 };',
          loader: 'js'
        }));
      }
    }
  ],
  alias: {
    '~': nuxtRoot
  },
  write: false
});

const mod = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);

test('Wave 4b verifies active catalogs and byte-identical R10+ copies across all 4 repos', () => {
  const ledger = JSON.parse(readFileSync(resolve(nuxtRoot, 'specifications/parity.json'), 'utf8'));
  const transitions = r10Transitions(repoRoot, ledger.sharedFiles, false);
  for (const [file, expectedId, expectedSteps] of [
    ['user-feedback-schema-catalog.json', 'USER-FEEDBACK-SCHEMA-CATALOG', 3],
    ['b31-persistence-schema-catalog.json', 'B31-PERSISTENCE-SCHEMA-CATALOG', 18]
  ]) {
    const nuxtText = readFileSync(resolve(nuxtRoot, 'specifications/requirements', file), 'utf8');
    const parsed = JSON.parse(nuxtText);
    assert.equal(parsed.id, expectedId);
    assert.equal(parsed.feature.steps.length, expectedSteps);
    for (const repo of ['go', 'rust', 'flutter']) {
      const activePath = 'contracts/requirements/' + file;
      const active = readFileSync(resolve(repoRoot, repo, activePath), 'utf8');
      const staged = transitions.get(repo)?.get(activePath);
      if (staged) {
        assert.equal(createHash('sha256').update(active.replaceAll('\r\n', '\n')).digest('hex'), staged.previous);
        const previous = JSON.parse(active);
        assert.equal(previous.id, expectedId);
        assert.equal(previous.revision, 1);
        assert.deepEqual(previous.feature.steps, parsed.feature.steps.filter(step => step.name !== 'UQ_PUSH_ENDPOINT'));
        const { ['a08-push-endpoint-unique-v1']: added, ...original } = parsed.migrationChecksums;
        assert.match(added, /^[0-9a-f]{64}$/);
        assert.deepEqual(previous.migrationChecksums, original);
      }
      const copy = staged ? readFileSync(resolve(repoRoot, repo, 'contracts', staged.path), 'utf8') : active;
      assert.equal(copy, nuxtText, `${repo} copy of ${file} must match nuxt authority`);
    }
  }
});

test('parseFeedbackSubmission validates categories, lengths, control chars, and platforms', () => {
  const valid = mod.parseFeedbackSubmission({
    category: 'UX',
    subject: '  侧边栏\t动效反馈  ',
    message: '在深色模式下弹簧手感曲线非常顺滑，建议保留。',
    page_path: '/zh/about\r\n',
    client_platform: 'Web'
  });
  assert.deepEqual(valid, {
    category: 'ux',
    subject: '侧边栏 动效反馈',
    message: '在深色模式下弹簧手感曲线非常顺滑，建议保留。',
    page_path: '/zh/about',
    client_platform: 'web'
  });

  const defaults = mod.parseFeedbackSubmission({
    subject: '默认字段测试',
    message: '验证缺省 category 与 client_platform 行为'
  });
  assert.equal(defaults.category, 'other');
  assert.equal(defaults.client_platform, 'web');
  assert.equal(defaults.page_path, null);

  assert.throws(() => mod.parseFeedbackSubmission({ subject: 'ok', message: '1234' }), err => err?.statusCode === 400);
  assert.throws(() => mod.parseFeedbackSubmission({ subject: '   ', message: 'valid message' }), err => err?.statusCode === 400);
  assert.throws(() => mod.parseFeedbackSubmission({ category: 'invalid', subject: 'ok', message: 'valid message' }), err => err?.statusCode === 400);
  assert.throws(() => mod.parseFeedbackSubmission({ client_platform: 'desktop', subject: 'ok', message: 'valid message' }), err => err?.statusCode === 400);
});

test('mapFeedbackRow and B3.1 Oracle row mappers normalize Oracle uppercase columns', () => {
  const fb = mod.mapFeedbackRow({
    FEEDBACK_ID: 12,
    USER_ID: 7,
    CATEGORY: 'bug',
    SUBJECT: '收藏页加载提示',
    MESSAGE: '切换群组帖子标签时希望显示骨架屏。',
    PAGE_PATH: '/zh/account/bookmarks',
    CLIENT_PLATFORM: 'flutter',
    STATUS: 'acknowledged',
    CREATED_AT: new Date('2026-12-16T10:00:00Z')
  });
  assert.equal(fb.feedback_id, 12);
  assert.equal(fb.category, 'bug');
  assert.equal(fb.client_platform, 'flutter');
  assert.equal(fb.status, 'acknowledged');

  const list = mod.mapUserListRow({
    LIST_ID: 5,
    OWNER_ID: 7,
    NAME: '独立创作者',
    DESCRIPTION: null,
    VISIBILITY: 'public',
    MEMBER_COUNT: 3,
    CREATED_AT: new Date('2026-12-16T08:00:00Z'),
    UPDATED_AT: new Date('2026-12-16T09:00:00Z')
  });
  assert.equal(list.id, 5);
  assert.equal(list.description, '');
  assert.equal(list.memberCount, 3);

  const prefs = mod.mapNotificationPrefsRow({
    USER_ID: 7,
    MENTIONS: 1,
    REPLIES: 0,
    LIKES: 1,
    FOLLOWS: 1,
    DIRECT_MESSAGES: 1,
    GROUP_EVENTS: 0,
    PUSH_ENABLED: 1,
    QUIET_HOURS_ENABLED: 1,
    QUIET_START: '22:30',
    QUIET_END: '07:30',
    TIMEZONE: 'Asia/Shanghai',
    UPDATED_AT: new Date('2026-12-16T09:00:00Z')
  });
  assert.equal(prefs.replies, false);
  assert.equal(prefs.quietHoursEnabled, true);
  assert.equal(prefs.timezone, 'Asia/Shanghai');

  const sub = mod.mapPushSubscriptionRow({
    SUBSCRIPTION_ID: 'sub123',
    USER_ID: 7,
    ENDPOINT: 'https://fcm.googleapis.com/fcm/send/abc',
    USER_AGENT: null,
    CREATED_AT: new Date('2026-12-16T08:00:00Z'),
    UPDATED_AT: new Date('2026-12-16T08:00:00Z')
  });
  assert.equal(sub.id, 'sub123');
  assert.equal(sub.userAgent, '');

  const job = mod.mapExportJobRow({
    JOB_ID: 'exp99',
    USER_ID: 7,
    EXPORT_FORMAT: 'zip',
    STATUS: 'ready',
    ARTIFACT_BYTES: 4096,
    CREATED_AT: new Date('2026-12-16T08:00:00Z'),
    EXPIRES_AT: new Date('2026-12-17T08:00:00Z')
  });
  assert.equal(job.format, 'zip');
  assert.equal(job.artifactBytes, 4096);
});

test('Go and Rust backends wire user-feedback and b31-persistence Oracle paths in full parity', () => {
  const goCatalog = readFileSync(resolve(repoRoot, 'go/contracts/schema_catalog.go'), 'utf8');
  assert.match(goCatalog, /UserFeedbackSchemaCatalog/);
  assert.match(goCatalog, /B31PersistenceSchemaCatalog/);

  const goServer = readFileSync(resolve(repoRoot, 'go/internal/server/server.go'), 'utf8');
  assert.match(goServer, /\/api\/v2\/feedback/);
  assert.match(goServer, /\/api\/v2\/users\/me\/feedback/);
  assert.match(goServer, /b31OracleRoute/);

  const goFeedback = readFileSync(resolve(repoRoot, 'go/internal/server/user_feedback.go'), 'utf8');
  assert.match(goFeedback, /n_user_feedback/);
  assert.match(goFeedback, /seq_user_feedback\.NEXTVAL/);

  const goB31Oracle = readFileSync(resolve(repoRoot, 'go/internal/server/b31_oracle.go'), 'utf8');
  for (const tbl of ['n_user_lists', 'n_user_list_members', 'n_post_threads', 'n_user_notif_prefs', 'n_push_subscriptions', 'n_account_export_jobs']) {
    assert.ok(goB31Oracle.includes(tbl), `Go b31_oracle.go missing table ${tbl}`);
  }

  const rustReadiness = readFileSync(resolve(repoRoot, 'rust/src/auth/readiness.rs'), 'utf8');
  assert.match(rustReadiness, /USER-FEEDBACK-SCHEMA-CATALOG/);
  assert.match(rustReadiness, /B31-PERSISTENCE-SCHEMA-CATALOG/);

  const rustSessions = readFileSync(resolve(repoRoot, 'rust/src/auth/sessions.rs'), 'utf8');
  assert.match(rustSessions, /\/api\/v2\/feedback/);
  assert.match(rustSessions, /\/api\/v2\/users\/me\/feedback/);
  assert.match(rustSessions, /fn run_b31_oracle/);

  const rustB31Oracle = readFileSync(resolve(repoRoot, 'rust/src/b31/oracle_store.rs'), 'utf8');
  for (const tbl of ['n_user_lists', 'n_user_list_members', 'n_post_threads', 'n_user_notif_prefs', 'n_push_subscriptions', 'n_account_export_jobs']) {
    assert.ok(rustB31Oracle.includes(tbl), `Rust b31/oracle_store.rs missing table ${tbl}`);
  }
});

test('Nuxt About page mounts UserFeedbackSection with symmetric zh/en i18n keys', () => {
  const about = readFileSync(resolve(nuxtRoot, 'app/pages/about.vue'), 'utf8');
  assert.match(about, /<UserFeedbackSection\s*\/>/);
  const zh = JSON.parse(readFileSync(resolve(nuxtRoot, 'i18n/locales/zh.json'), 'utf8'));
  const en = JSON.parse(readFileSync(resolve(nuxtRoot, 'i18n/locales/en.json'), 'utf8'));
  assert.deepEqual(Object.keys(zh.about.feedbackForm).sort(), Object.keys(en.about.feedbackForm).sort());
  assert.deepEqual(
    Object.keys(zh.about.feedbackForm.categories).sort(),
    Object.keys(en.about.feedbackForm.categories).sort()
  );
  assert.deepEqual(
    Object.keys(zh.about.feedbackForm.statuses).sort(),
    Object.keys(en.about.feedbackForm.statuses).sort()
  );
});

test('Wave 5 parity upgrades: glass intensity UI, tweet edit, mutual-following, sw-push, B3.1 union, B3.2 real Oracle SQL', () => {
  const appearance = readFileSync(resolve(nuxtRoot, 'app/pages/account/appearance.vue'), 'utf8');
  assert.match(appearance, /glassIntensity/);
  assert.match(appearance, /glassOptions/);

  const sidebar = readFileSync(resolve(nuxtRoot, 'app/components/AppSidebar.vue'), 'utf8');
  assert.match(sidebar, /\/about#in-app-feedback/);

  const tweetDetail = readFileSync(resolve(nuxtRoot, 'app/pages/tweet/[id].vue'), 'utf8');
  assert.match(tweetDetail, /v2UpdatePost/);
  assert.match(tweetDetail, /openEditDialog/);

  const nuxtProfile = readFileSync(resolve(nuxtRoot, 'app/pages/user/[id]/profile.vue'), 'utf8');
  assert.match(nuxtProfile, /v2ListMutualFollowing/);
  const profileDir = resolve(repoRoot, 'flutter/lib/features/users/presentation');
  const flutterProfile = readFileSync(resolve(profileDir, 'profile_screen.dart'), 'utf8');
  const controller = readFileSync(resolve(profileDir, 'profile_controller.dart'), 'utf8');
  assert.match(flutterProfile, /part\s+'profile_controller\.dart';/);
  assert.match(flutterProfile, /class\s+_ProfileScreenState\s+extends\s+_ProfileController\b/);
  assert.match(controller, /part of\s+'profile_screen\.dart';/);
  assert.match(controller, /\.read\(usersApiProvider\)\s*\.getMutualFollowing\(user\.userId\b/);

  const swPush = readFileSync(resolve(nuxtRoot, 'public/sw-push.js'), 'utf8');
  assert.match(swPush, /addEventListener\('push'/);
  assert.match(swPush, /addEventListener\('notificationclick'/);

  // Verify B3.1 list timeline unions n_posts across all 3 backends
  for (const rel of [
    'nuxt/server/services/b31/oracle-store.ts',
    'go/internal/server/b31_oracle.go',
    'rust/src/b31/oracle_store.rs'
  ]) {
    const src = readFileSync(resolve(repoRoot, rel), 'utf8');
    assert.match(src, /UNION ALL[\s\S]*FROM n_posts np/, `${rel} must union n_posts in listTimeline`);
  }

  // Verify B3.2 OG Meta uses real Oracle schema columns across all 3 backends
  for (const rel of [
    'nuxt/server/handlers/b32/og-meta.get.ts',
    'go/internal/server/b32_og_etag.go',
    'rust/src/b32/og_etag.rs'
  ]) {
    const src = readFileSync(resolve(repoRoot, rel), 'utf8');
    assert.match(src, /u\.user_id = p\.author_id/, `${rel} must join n_posts.author_id`);
    assert.match(src, /p\.is_deleted = 0/, `${rel} must check n_posts.is_deleted = 0`);
    assert.match(src, /privacy = 'public' AND is_active = 1 AND is_deleted = 0/, `${rel} must check n_groups real columns`);
    assert.match(src, /name_lower = LOWER\(:name\)/, `${rel} must query n_tags.name_lower`);
  }
});
