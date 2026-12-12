import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const { outputFiles } = await build({
  stdin: {
    contents: `export { resolveStartupCursorKey } from './server/handlers/global-search/startup';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  external: ['node:*'],
  plugins: [{
    name: 'startup-mocks',
    setup(builder) {
      builder.onResolve({ filter: /^(?:#imports|h3)$/ }, args => ({ path: args.path, namespace: 'stub' }));
      builder.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({
        contents: args.path === 'h3'
          ? 'export const createError = e => Object.assign(new Error(e.message), e);'
          : 'export const defineNitroPlugin = fn => fn;',
        loader: 'js',
      }));
    },
  }],
});

const { resolveStartupCursorKey } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`
);

const validKey = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString('base64url');

test('resolveStartupCursorKey boots cleanly when unset and stays strict when misconfigured', () => {
  assert.equal(resolveStartupCursorKey({}), null);
  assert.equal(resolveStartupCursorKey({ NEKO_NUXT_SEARCH_DRAFT: '0', SEARCH_CURSOR_KEY_B64URL: 'bad' }), null);
  assert.equal(resolveStartupCursorKey({ NEKO_NUXT_SEARCH_DRAFT: 'false', SEARCH_CURSOR_KEY_B64URL: 'bad' }), null);

  const key = resolveStartupCursorKey({ SEARCH_CURSOR_KEY_B64URL: validKey });
  assert.ok(Buffer.isBuffer(key));
  assert.equal(key.length, 32);

  assert.throws(() => resolveStartupCursorKey({ SEARCH_CURSOR_KEY_B64URL: 'not-valid' }));
  assert.throws(() => resolveStartupCursorKey({ NEKO_NUXT_SEARCH_DRAFT: '1' }));
});
