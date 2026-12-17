import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');

test('ui-preferences and group-post-bookmarks schema catalogs match Nuxt schema sources', () => {
  for (const script of ['scripts/ui-preferences-schema-catalog.mjs', 'scripts/group-post-bookmarks-schema-catalog.mjs']) {
    execFileSync(process.execPath, [fileURLToPath(new URL(`../${script}`, import.meta.url)), '--check']);
  }
});

test('parseUiPreferencesPatch validates enums and normalizes fields', async () => {
  const built = await build({
    stdin: {
      contents: "export { parseUiPreferencesPatch, mapUiPreferencesRow } from './server/services/v2/ui-preferences.ts';",
      resolveDir: root,
      loader: 'ts'
    },
    alias: { '~': root, '@': root + 'app' },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'esm',
    plugins: [{
      name: 'stub-deps',
      setup(b) {
        b.onResolve({ filter: /database\/readiness/ }, a => ({ path: a.path, namespace: 'stub-readiness' }));
        b.onLoad({ filter: /.*/, namespace: 'stub-readiness' }, () => ({ contents: 'export const requireFeatureSchema = async () => {};' }));
        b.onResolve({ filter: /^(h3|oracledb|ioredis)$/ }, a => ({ path: a.path, namespace: 'stub-ext' }));
        b.onLoad({ filter: /.*/, namespace: 'stub-ext' }, () => ({
          contents: `
            export const createError = (opts) => Object.assign(new Error(opts?.statusMessage || 'error'), opts);
            export const setResponseHeader = () => {};
            export const getResponseHeader = () => null;
            export const removeResponseHeader = () => {};
            export const getHeader = () => null;
            export const getRequestHeader = () => null;
            export const getRequestIP = () => '127.0.0.1';
            export const getRequestURL = () => new URL('http://localhost/api/v2/users/me/ui-preferences');
            export const getQuery = () => ({});
            export const getRouterParam = () => '';
            export const readBody = async () => ({});
            export const readRawBody = async () => '';
            export const defineEventHandler = (fn) => fn;
            export default {};
          `
        }));
      }
    }]
  });
  const mod = await import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));

  const valid = mod.parseUiPreferencesPatch({
    theme_mode: 'dark',
    font_size: 'large',
    compact_mode: true,
    motion_feel: 'springy',
    glass_intensity: 'subtle'
  }, 42);
  assert.deepEqual(valid.binds, {
    user_id: 42,
    theme_mode: 'dark',
    font_size: 'large',
    compact_mode: 1,
    motion_feel: 'springy',
    glass_intensity: 'subtle'
  });

  for (const bad of [
    { theme_mode: 'neon' },
    { font_size: 'huge' },
    { motion_feel: 'bouncy' },
    { glass_intensity: 'max' }
  ]) {
    assert.throws(() => mod.parseUiPreferencesPatch(bad, 42), err => err?.statusCode === 400);
  }

  const mapped = mod.mapUiPreferencesRow({
    USER_ID: 42,
    THEME_MODE: 'dark',
    FONT_SIZE: 'small',
    COMPACT_MODE: 1,
    MOTION_FEEL: 'crisp',
    GLASS_INTENSITY: 'subtle',
    UPDATED_AT: new Date('2026-12-16T12:00:00.000Z')
  });
  assert.deepEqual(mapped, {
    user_id: 42,
    theme_mode: 'dark',
    font_size: 'small',
    compact_mode: true,
    motion_feel: 'crisp',
    glass_intensity: 'subtle',
    updated_at: '2026-12-16T12:00:00.000Z'
  });
});

test('MY_GROUP_BOOKMARKS_SQL filters visibility, blocks, deleted posts and orders by bookmarked_at DESC', t => {
  const src = read('../server/services/v2/group-post-bookmarks.ts');
  const sql = src.match(/export const MY_GROUP_BOOKMARKS_SQL = `([\s\S]+?)`;/)[1];
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE n_groups (group_id, name, slug, is_active, is_deleted, privacy);
    CREATE TABLE n_group_members (group_id, user_id, status);
    CREATE TABLE n_users (user_id, is_active);
    CREATE TABLE n_user_blocks (user_id, target_user_id);
    CREATE TABLE n_group_posts (post_id, group_id, author_id, content, media_urls,
      is_pinned, is_announcement, likes_count, comments_count, views_count, created_at, updated_at, is_deleted);
    CREATE TABLE n_group_post_likes (post_id, user_id);
    CREATE TABLE n_group_post_bookmarks (user_id, group_id, post_id, created_at);

    INSERT INTO n_groups VALUES
      (1, 'Public Writers', 'public-writers', 1, 0, 'public'),
      (2, 'Private Club', 'private-club', 1, 0, 'private'),
      (3, 'Secret Unjoined', 'secret-unjoined', 1, 0, 'private');
    INSERT INTO n_group_members VALUES (2, 42, 'active');
    INSERT INTO n_users VALUES (10, 1), (11, 1), (12, 0), (42, 1);
    INSERT INTO n_user_blocks VALUES (42, 11);
    INSERT INTO n_group_posts VALUES
      (101, 1, 10, 'older public bookmark', NULL, 0, 0, 2, 1, 9, '2026-12-01', '2026-12-01', 0),
      (102, 2, 10, 'newer private member bookmark', NULL, 1, 0, 5, 0, 12, '2026-12-02', '2026-12-02', 0),
      (103, 3, 10, 'inaccessible private group', NULL, 0, 0, 0, 0, 1, '2026-12-03', '2026-12-03', 0),
      (104, 1, 11, 'blocked author', NULL, 0, 0, 0, 0, 1, '2026-12-04', '2026-12-04', 0),
      (105, 1, 12, 'inactive author', NULL, 0, 0, 0, 0, 1, '2026-12-05', '2026-12-05', 0),
      (106, 1, 10, 'deleted post', NULL, 0, 0, 0, 0, 1, '2026-12-06', '2026-12-06', 1);
    INSERT INTO n_group_post_likes VALUES (102, 42);
    INSERT INTO n_group_post_bookmarks VALUES
      (42, 1, 101, '2026-12-10T10:00:00'),
      (42, 2, 102, '2026-12-11T10:00:00'),
      (42, 3, 103, '2026-12-12T10:00:00'),
      (42, 1, 104, '2026-12-13T10:00:00'),
      (42, 1, 105, '2026-12-14T10:00:00'),
      (42, 1, 106, '2026-12-15T10:00:00');
  `);
  const rows = db.prepare(sql).all({ viewer_id: 42, start_row: 1, end_row: 20 });
  assert.deepEqual(rows.map(r => r.post_id), [102, 101]);
  assert.equal(rows[0].total, 2);
  assert.equal(rows[0].is_liked_by_me, 1);
  assert.equal(rows[0].group_slug, 'private-club');
  assert.equal(rows[1].is_liked_by_me, 0);
  assert.equal(rows[1].group_slug, 'public-writers');
});

test('Go and Rust backends ship parity routes and catalogs for ui-preferences and group-post-bookmarks', {
  skip: !existsSync(new URL('../../go/internal/server/ui_preferences.go', import.meta.url)) ||
    !existsSync(new URL('../../rust/src/users/ui_preferences.rs', import.meta.url))
}, () => {
  const goServer = read('../../go/internal/server/server.go');
  const goCatalog = read('../../go/contracts/schema_catalog.go');
  assert.match(goServer, /\/api\/v2\/users\/me\/ui-preferences/);
  assert.match(goServer, /\/api\/v2\/users\/me\/group-bookmarks/);
  assert.match(goServer, /groupPostBookmarkRoute/);
  assert.match(goCatalog, /ui-preferences-schema-catalog\.json/);
  assert.match(goCatalog, /group-post-bookmarks-schema-catalog\.json/);

  const rustSessions = read('../../rust/src/auth/sessions.rs');
  const rustReadiness = read('../../rust/src/auth/readiness.rs');
  assert.match(rustSessions, /\/api\/v2\/users\/me\/ui-preferences/);
  assert.match(rustSessions, /\/api\/v2\/users\/me\/group-bookmarks/);
  assert.match(rustSessions, /\/api\/v2\/groups\/\{id\}\/posts\/\{post_id\}\/bookmarks/);
  assert.match(rustReadiness, /ui-preferences-schema-catalog\.json/);
  assert.match(rustReadiness, /group-post-bookmarks-schema-catalog\.json/);
});
