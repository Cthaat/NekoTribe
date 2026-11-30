// Offline public-vector exporter. It exercises the actual Nuxt source and
// observes the bytes passed to the native HMAC implementation.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const [candidateTree, authorityTree, candidateHead, candidateTreeId] = process.argv.slice(2);
const tree = resolve(candidateTree);
const git = arg => execFileSync('git', ['-C', tree, 'rev-parse', arg], { encoding: 'utf8', timeout: 3000 }).trim();
if (git('HEAD') !== candidateHead || git('HEAD^{tree}') !== candidateTreeId) throw new Error('Unexpected candidate identity');
const requireFromTree = createRequire(join(tree, 'package.json'));
const { build } = requireFromTree('esbuild');
const probe = {
  name: 'public-b23-hmac-observer',
  setup(plugin) {
    plugin.onResolve({ filter: /^node:crypto$/ }, () => ({ path: 'capture', namespace: 'b23-public-hmac' }));
    plugin.onResolve({ filter: /^b23-native-crypto$/ }, () => ({ path: 'node:crypto', external: true }));
    plugin.onLoad({ filter: /.*/, namespace: 'b23-public-hmac' }, () => ({
      contents: `import { createHmac as nativeHmac } from 'b23-native-crypto';
        let lastFrame = '';
        export const frame = () => lastFrame;
        export function createHmac(...args) {
          const native = nativeHmac(...args), parts = [];
          return { update(bytes) { parts.push(Buffer.from(bytes)); native.update(bytes); return this; },
            digest(encoding) { lastFrame = Buffer.concat(parts).toString('hex'); return native.digest(encoding); } };
        }`
    }));
    plugin.onResolve({ filter: /^b23-captured-frame$/ }, () => ({ path: 'capture', namespace: 'b23-public-hmac' }));
  }
};
const { outputFiles } = await build({
  stdin: { resolveDir: tree, loader: 'js', contents: `
    export { translationCacheKey, configuredTranslationCacheKey } from './server/services/ai/translation-cache.ts';
    export { permitsTranslationLinks } from './server/services/ai/translation-links.ts';
    export { frame } from 'b23-captured-frame';` },
  bundle: true, platform: 'node', format: 'esm', write: false, plugins: [probe]
});
const candidate = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].text).toString('base64'));
const publicFile = name => JSON.parse(readFileSync(join(authorityTree, 'specifications/drafts/b23', name), 'utf8'));
const vectors = publicFile('translation-cache-v1.json');
const golden = vectors.vectors.map(vector => {
  const [, keyGeneration, deployment, accountId, text, source, target, , configurationRevision, bindingGeneration] = vector.values;
  const key = candidate.translationCacheKey(Buffer.from(vectors.fixture_key_hex, 'hex'), { text, source, target },
    { keyGeneration, deployment, accountId: Number(accountId), configurationRevision: Number(configurationRevision), bindingGeneration });
  return { id: vector.id, key, frameHex: candidate.frame() };
});
const linkFixtures = publicFile('translation-link-vectors.json');
const links = linkFixtures.cases.map(item => ({ id: item.id, accept: candidate.permitsTranslationLinks(item.input, item.output) }));
const [, , deployment, accountId, text, source, target, , configurationRevision, bindingGeneration] = vectors.vectors[0].values;
process.env.NEKO_B23_TRANSLATION_CACHE_KEY_HEX = vectors.fixture_key_hex;
process.env.NEKO_B23_TRANSLATION_DEPLOYMENT = deployment;
const configured = generation => {
  process.env.NEKO_B23_TRANSLATION_CACHE_KEY_GENERATION = generation;
  return candidate.configuredTranslationCacheKey({ text, source, target }, Number(accountId), Number(configurationRevision), bindingGeneration);
};
if (configured('3') === null) throw new Error('Canonical fixture identity does not configure the candidate cache');
console.log(JSON.stringify({ stack: 'nuxt', head: candidateHead, tree: candidateTreeId, golden, links,
  acceptsGeneration03: configured('03') !== null }));
