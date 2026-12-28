import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const built = await build({
  stdin: {
    contents: `
      export * from './server/services/b32/og-etag.ts';
      export * from './server/utils/b32-draft.ts';
    `,
    resolveDir: root,
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false
});
const b32 = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);

// These fixed values exist only to verify the published cross-backend hashes.
const post = {
  type: 'post', id: '101', title: 'Hello NekoTribe Public Post',
  description: 'Public post description for OG meta preview.',
  image: 'https://cdn.nekotribe.example/media/post-101.png',
  url: 'https://nekotribe.example/posts/101',
  siteName: 'NekoTribe', updatedAt: '2026-12-01T00:00:00Z'
};
const tag = {
  type: 'tag', id: 'rust', title: '#rust',
  description: 'Topic #rust discussions and community showcases.',
  image: null, url: 'https://nekotribe.example/tags/rust',
  siteName: 'NekoTribe', updatedAt: '2026-12-01T00:00:00Z'
};
function evaluateFixture(input) {
  const resolvedPayload = [post, tag].find(item =>
    item.type === input.query.type && item.id === input.query.id);
  return b32.evaluateOgRequest({ ...input, resolvedPayload });
}

test('B3.2 handler defaults on and respects NUXT_B32_ENABLE=0', () => {
  const prev = process.env.NUXT_B32_ENABLE;
  try {
    delete process.env.NUXT_B32_ENABLE;
    assert.equal(b32.b32Enabled(), true);
    assert.equal(b32.b32OgNitroHandlers(import.meta.url).length, 1);
    process.env.NUXT_B32_ENABLE = '0';
    assert.equal(b32.b32Enabled(), false);
    assert.deepEqual(b32.b32OgNitroHandlers(import.meta.url), []);
    process.env.NUXT_B32_ENABLE = '1';
    assert.equal(b32.b32Enabled(), true);
    assert.equal(b32.b32OgNitroHandlers(import.meta.url).length, 1);
  } finally {
    if (prev === undefined) delete process.env.NUXT_B32_ENABLE;
    else process.env.NUXT_B32_ENABLE = prev;
  }
});

test('B3.2 produces deterministic backend-isolated strong ETags and honors cache/auth rules', () => {
  const res200 = evaluateFixture({ query: { type: 'post', id: '101' }, headers: {} });
  assert.equal(res200.status, 200);
  assert.equal(res200.headers.ETag, '"nuxt-b32v1-179ec5084f6626f4"');
  assert.equal(res200.headers['Cache-Control'], 'public, max-age=60, stale-while-revalidate=300');
  assert.equal(res200.headers.Vary, 'Authorization, Cookie, Accept-Encoding');

  const tag200 = evaluateFixture({ query: { type: 'tag', id: 'rust' }, headers: {} });
  assert.equal(tag200.headers.ETag, '"nuxt-b32v1-f0fc9d65b4c527ec"');

  // Same backend strong match -> 304
  const res304 = evaluateFixture({
    query: { type: 'post', id: '101' },
    headers: { ifNoneMatch: '"other", "nuxt-b32v1-179ec5084f6626f4"' }
  });
  assert.equal(res304.status, 304);

  // Cross-backend ETag (go / rust) or weak ETag -> 200
  for (const mismatch of [
    '"go-b32v1-179ec5084f6626f4"',
    '"rust-b32v1-179ec5084f6626f4"',
    'W/"nuxt-b32v1-179ec5084f6626f4"'
  ]) {
    const r = evaluateFixture({ query: { type: 'post', id: '101' }, headers: { ifNoneMatch: mismatch } });
    assert.equal(r.status, 200, mismatch);
  }

  // Authorization or Cookie forces private, no-store and disables 304
  for (const authHdrs of [
    { authorization: 'Bearer tok', ifNoneMatch: '"nuxt-b32v1-179ec5084f6626f4"' },
    { cookie: 'access_token=abc', ifNoneMatch: '"nuxt-b32v1-179ec5084f6626f4"' }
  ]) {
    const r = evaluateFixture({ query: { type: 'post', id: '101' }, headers: authHdrs });
    assert.equal(r.status, 200);
    assert.equal(r.headers['Cache-Control'], 'private, no-store');
  }

  // Private/missing -> 40401, invalid query -> 42201
  assert.throws(
    () => evaluateFixture({ query: { type: 'post', id: 'private-999' }, headers: {} }),
    err => err?.data?.code === 40401
  );
  assert.throws(
    () => evaluateFixture({ query: { type: 'invalid', id: '101' }, headers: {} }),
    err => err?.data?.code === 42201
  );
});

const handlerBuild = await build({
  entryPoints: [fileURLToPath(new URL('../server/handlers/b32/og-meta.get.ts', import.meta.url))],
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  plugins: [{
    name: 'og-request-boundary',
    setup(builder) {
      builder.onResolve({ filter: /^(h3|\.\.\/\.\.\/utils\/v2)$/ }, ({ path }) =>
        ({ path, namespace: 'stub' }));
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, ({ path }) => ({
        contents: path === 'h3' ? `
          export const defineEventHandler = fn => fn;
          export const getQuery = event => event.query;
          export const getRequestURL = () => new URL('https://preview.test');
          export const getHeader = (event, key) => event.headers[key];
          export const setResponseHeader = (event, key, value) => { event.out[key] = value; };
          export const setResponseStatus = (event, status) => { event.status = status; };
          export const createError = fields => Object.assign(new Error(fields.message), fields);
        ` : `
          export const v2Ok = data => ({ data });
          export const v2WithConnection = (event, fn) => fn(event);
          export const v2One = (event, sql, binds) => {
            event.queryLog.push({ sql, binds });
            if (event.offline) throw Error('unavailable');
            return event.row;
          };
        `
      }));
    }
  }]
});
const { default: preview } = await import(`data:text/javascript;base64,${Buffer.from(handlerBuild.outputFiles[0].text).toString('base64')}`);

function request(type, id, row, headers = {}) {
  return { query: { type, id }, row, headers, out: {}, queryLog: [], status: 200 };
}

test('real post 101 replaces the sample and visibility is rechecked before 304', async () => {
  const row = { DISPLAY_NAME: 'Ada', CONTENT_TEXT: '真实公开内容', UPDATED_ISO: '2026-12-11T00:00:00Z' };
  const first = request('post', '101', row);
  const { data } = await preview(first);
  assert.equal(data.description, row.CONTENT_TEXT);
  assert.equal(data.url, 'https://preview.test/tweet/101');
  assert.equal(first.queryLog[0].binds.id, '101');
  const headers = { 'if-none-match': first.out.ETag };
  const same = request('post', '101', row, headers);
  assert.equal(await preview(same), null);
  assert.equal(same.status, 304);
  assert.equal(same.queryLog.length, 1);
  const edited = request('post', '101', { ...row, CONTENT_TEXT: '已修改' }, headers);
  assert.equal((await preview(edited)).data.description, '已修改');
  assert.notEqual(edited.out.ETag, first.out.ETag);
  const signed = request('post', '101', row, { ...headers, cookie: 'session=test' });
  assert.equal((await preview(signed)).code, 200);
  assert.equal(signed.out['Cache-Control'], 'private, no-store');
});

test('missing and offline queries cannot revive a cached sample or return 304', async () => {
  for (const target of [post, tag]) {
    for (const offline of [false, true]) {
      const event = request(target.type, target.id, null, {
        'if-none-match': b32.computeBackendEtag(target)
      });
      event.offline = offline;
      await assert.rejects(preview(event), error => error?.data?.code === 40401);
      assert.equal(event.queryLog.length, 1);
      assert.equal(event.out['Cache-Control'], 'private, no-store');
      assert.equal(event.out.ETag, undefined);
      assert.equal(event.out.Vary, b32.B32_VARY);
    }
  }
});

test('tag rust uses the public post count and account visibility filters', async () => {
  const event = request('tag', 'rust', { NAME: 'Rust', USAGE_COUNT: 2, UPDATED_ISO: tag.updatedAt });
  const { data } = await preview(event);
  assert.equal(data.url, 'https://preview.test/tags/Rust');
  assert.match(data.description, /2 posts/);
  const sql = event.queryLog[0].sql;
  assert.match(sql, /COUNT\(\*\)/);
  assert.match(sql, /p\.visibility = 'public'/);
  assert.match(sql, /p\.is_deleted = 0/);
  assert.match(sql, /u\.status = 'active'/);
  assert.match(sql, /profile_visibility/);
});

test('profiles and groups require eligible accounts and preserve large group ids', async () => {
  const user = request('user', '42', null);
  const group = request('group', '9007199254740993', null);
  for (const event of [user, group]) {
    await assert.rejects(preview(event), error => error?.data?.code === 40401);
    assert.match(event.queryLog[0].sql, /u\.status = 'active'/);
  }
  assert.match(user.queryLog[0].sql, /profile_visibility/);
  assert.match(group.queryLog[0].sql, /privacy = 'public'/);
  assert.equal(group.queryLog[0].binds.val, '9007199254740993');
});
