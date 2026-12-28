import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clientRuntimeChunk, normalizeCssSourcemap } from '../config/vite-build.ts';

test('migrate Nuxt client and SSR CSS source maps without changing explicit Vite options', () => {
  for (const enabled of [false, true]) {
    const config = { css: { devSourcemap: enabled, transformer: 'postcss' } };
    normalizeCssSourcemap(config);
    normalizeCssSourcemap(config);
    assert.deepEqual(config, {
      css: { transformer: 'postcss' }, dev: { sourcemap: { css: enabled } }
    });
  }
  for (const sourcemap of [true, false, { css: false }, { js: false }]) {
    const expected = structuredClone(sourcemap);
    if (typeof expected === 'object') expected.css ??= true;
    const config = { css: { devSourcemap: true }, dev: { sourcemap, warmup: [] } };
    normalizeCssSourcemap(config);
    assert.deepEqual(config, { css: {}, dev: { sourcemap: expected, warmup: [] } });
  }
  const current = { css: {}, dev: { sourcemap: false } };
  normalizeCssSourcemap(current);
  assert.deepEqual(current, { css: {}, dev: { sourcemap: false } });
});

test('split only initial client UI dependencies and keep Nuxt route and layout grouping', () => {
  const plugin = clientRuntimeChunk();
  assert.equal(plugin.applyToEnvironment({ name: 'client' }), true);
  assert.equal(plugin.applyToEnvironment({ name: 'ssr' }), false);
  const groups = [{ name: 'entry' }, { name: 'layout' }];
  const result = plugin.outputOptions.handler({ codeSplitting: { groups } });
  const [runtime, ...preserved] = result.codeSplitting.groups;
  assert.deepEqual(preserved, [{ name: 'entry' }, { name: 'layout' }]);
  assert.deepEqual(runtime.tags, ['$initial']);
  assert.match('/app/node_modules/@vue/runtime-core/index.js', runtime.test);
  assert.match('D:\\app\\node_modules\\reka-ui\\dist\\index.js', runtime.test);
  assert.doesNotMatch('/app/node_modules/vue-chartjs/index.js', runtime.test);
  assert.doesNotMatch('/app/pages/account.vue', runtime.test);
  assert.equal(plugin.outputOptions.handler({ codeSplitting: false }), undefined);
});
