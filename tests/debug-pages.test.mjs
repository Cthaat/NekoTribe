import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { loadNuxtConfig } from '@nuxt/kit';

const cwd = fileURLToPath(new URL('../', import.meta.url));

test('retired debug pages and debugPages hook are removed while meow.vue stays active', async () => {
  for (const retired of [
    'app/pages/test.vue',
    'app/pages/test-token-refresh.vue',
    'app/pages/ws/index.vue',
    'app/middleware/dev-only.global.ts'
  ]) {
    assert.equal(existsSync(`${cwd}${retired}`), false, `Expected ${retired} to be deleted`);
  }
  assert.equal(existsSync(`${cwd}app/pages/meow.vue`), true, 'Active posting page app/pages/meow.vue must be preserved');

  const config = await loadNuxtConfig({ cwd, dotenv: false, globalRc: false });
  assert.equal(config.modules.some(module => module?.name === 'debugPages'), false);
});
