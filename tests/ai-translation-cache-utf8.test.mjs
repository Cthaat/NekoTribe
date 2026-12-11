import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const { outputFiles } = await build({
  stdin: { contents: "export { readTranslationCache } from './server/services/ai/translation-cache.ts'",
    resolveDir: root, loader: 'ts' },
  bundle: true, write: false, platform: 'node', format: 'esm'
});
const { readTranslationCache } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64'));

test('translation cache separates malformed UTF-8 from a literal replacement character', async () => {
  const invalid = Buffer.concat([Buffer.from('{"version":1,"text":"a'), Buffer.from([0xff]), Buffer.from('b"}')]);
  const valid = Buffer.from('{"version":1,"text":"a\uFFFDb"}');
  // These fixtures are indistinguishable after a lossy Redis string conversion.
  assert.equal(invalid.toString('utf8'), valid.toString('utf8'));
  for (const [value, expected] of [[invalid, null], [valid, 'a\uFFFDb']]) {
    const redis = {
      async getrange() { assert.fail('cache reads must retain the original Redis bytes'); },
      async getrangeBuffer(key, start, end) {
        assert.deepEqual([key, start, end], ['public-fixture-key', 0, 6 * 16384 + 32]);
        return value;
      }
    };
    assert.equal(await readTranslationCache(redis, 'public-fixture-key'), expected);
  }
});
