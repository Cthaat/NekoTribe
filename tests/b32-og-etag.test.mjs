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
  const res200 = b32.evaluateOgRequest({ query: { type: 'post', id: '101' }, headers: {} });
  assert.equal(res200.status, 200);
  assert.equal(res200.headers.ETag, '"nuxt-b32v1-179ec5084f6626f4"');
  assert.equal(res200.headers['Cache-Control'], 'public, max-age=60, stale-while-revalidate=300');
  assert.equal(res200.headers.Vary, 'Authorization, Cookie, Accept-Encoding');

  const tag200 = b32.evaluateOgRequest({ query: { type: 'tag', id: 'rust' }, headers: {} });
  assert.equal(tag200.headers.ETag, '"nuxt-b32v1-f0fc9d65b4c527ec"');

  // Same backend strong match -> 304
  const res304 = b32.evaluateOgRequest({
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
    const r = b32.evaluateOgRequest({ query: { type: 'post', id: '101' }, headers: { ifNoneMatch: mismatch } });
    assert.equal(r.status, 200, mismatch);
  }

  // Authorization or Cookie forces private, no-store and disables 304
  for (const authHdrs of [
    { authorization: 'Bearer tok', ifNoneMatch: '"nuxt-b32v1-179ec5084f6626f4"' },
    { cookie: 'access_token=abc', ifNoneMatch: '"nuxt-b32v1-179ec5084f6626f4"' }
  ]) {
    const r = b32.evaluateOgRequest({ query: { type: 'post', id: '101' }, headers: authHdrs });
    assert.equal(r.status, 200);
    assert.equal(r.headers['Cache-Control'], 'private, no-store');
  }

  // Private/missing -> 40401, invalid query -> 42201
  assert.throws(
    () => b32.evaluateOgRequest({ query: { type: 'post', id: 'private-999' }, headers: {} }),
    err => err?.data?.code === 40401
  );
  assert.throws(
    () => b32.evaluateOgRequest({ query: { type: 'invalid', id: '101' }, headers: {} }),
    err => err?.data?.code === 42201
  );
});
