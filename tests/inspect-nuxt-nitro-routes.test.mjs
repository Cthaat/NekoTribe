import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { gitBlob, requireDraftFlags, validateNitroHandlers } from '../scripts/inspect-nuxt-nitro-routes.mjs';

const handler = 'server/handlers/posts/revisions.get.ts';
const key = 'GET /api/v2/posts/{id}/revisions';
const content = Buffer.from('export default () => null;\n');

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(resolve(tmpdir(), 'nuxt-nitro-routes-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = resolve(root, handler);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  const registry = [{ route: '/api/v2/posts/:id/revisions', method: 'get', handler: file }];
  const expected = { [key]: { nitroHandler: handler, gitBlob: gitBlob(content) } };
  return { file, registry, verify: handlers => validateNitroHandlers(root, handlers, expected) };
}

test('effective Nitro entries export canonical methods, paths and tracked handler bytes', t => {
  const { registry, verify } = fixture(t);
  assert.deepEqual(verify(registry), [
    { method: 'GET', path: '/api/v2/posts/{id}/revisions', handler, gitBlob: gitBlob(content) }
  ]);
});

test('the check fails with the approved files but no registered route', t => {
  const { verify } = fixture(t);
  assert.throws(() => verify([]), /Missing Nitro registration/);
});

test('the check fails on a duplicate registration', t => {
  const { registry, verify } = fixture(t);
  assert.throws(() => verify([...registry, { ...registry[0] }]), /Duplicate Nitro registration/);
});

test('the check fails on a wrong method, path or catchall', t => {
  const { registry, verify } = fixture(t);
  assert.throws(() => verify([{ ...registry[0], method: 'post' }]), /Unexpected Nitro registration/);
  assert.throws(() => verify([{ ...registry[0], route: '/api/v2/posts/:id/history' }]), /Unexpected Nitro registration/);
  assert.throws(() => verify([{ ...registry[0], route: '/api/v2/posts/**' }]), /Unsupported Nitro route/);
});

test('the check fails on a different handler path even with the expected bytes', t => {
  const { file, registry, verify } = fixture(t);
  const other = resolve(dirname(file), 'other.get.ts');
  writeFileSync(other, content);
  assert.throws(() => verify([{ ...registry[0], handler: other }]), /Wrong Nitro handler/);
});

test('the check fails when the registered handler has different bytes', t => {
  const { file, registry, verify } = fixture(t);
  writeFileSync(file, 'export default () => 1;\n');
  assert.throws(() => verify(registry), /Wrong Nitro handler blob/);
});

test('explicit discovery requires both frozen draft flags', () => {
  const flags = { NEKO_NUXT_BOOKMARK_COLLECTIONS_DRAFT: '1', NEKO_NUXT_POST_REVISIONS_DRAFT: '1' };
  assert.doesNotThrow(() => requireDraftFlags(flags));
  assert.throws(() => requireDraftFlags({ ...flags, NEKO_NUXT_BOOKMARK_COLLECTIONS_DRAFT: '0' }), /BOOKMARK_COLLECTIONS_DRAFT/);
  assert.throws(() => requireDraftFlags({ ...flags, NEKO_NUXT_POST_REVISIONS_DRAFT: undefined }), /POST_REVISIONS_DRAFT/);
});
