import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const schemaBlob = '8077d7f3296746f2cf324550765bd119bac3ba59';
const readFlags = ['NEKO_NUXT_CHAT_THREADS_DRAFT', 'NEKO_NUXT_CHAT_SEARCH_DRAFT', 'NEKO_NUXT_CALL_HISTORY_DRAFT'];
const paths = new Map([
  ['/api/v2/chat/messages/search', 'server/handlers/chat-search/search.get.ts'],
  ['/api/v2/chat/channels/{channel_id}/messages/{message_id}/thread', 'server/handlers/chat-threads/thread.get.ts'],
  ['/api/v2/calls/history', 'server/handlers/call-history/history.get.ts'],
]);

const gitBlob = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

export async function discoverB22Candidate(root, candidate) {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  const requireValue = (condition, message) => { if (!condition) throw new Error(message); };
  requireValue(/^[0-9a-f]{40}$/.test(candidate) && git('rev-parse', 'HEAD') === candidate, 'B2.2: candidate HEAD differs');
  for (const input of ['nuxt.config.ts', 'package.json', 'yarn.lock']) {
    requireValue(gitBlob(readFileSync(resolve(root, input))) === git('rev-parse', `HEAD:${input}`),
      `B2.2: dirty candidate input ${input}`);
  }
  requireValue(gitBlob(readFileSync(resolve(root, 'server/database/schema-definition.mjs'))) === schemaBlob,
    'B2.2: missing pinned independent schema');
  requireValue(readFlags.every(flag => process.env[flag] === '1'), 'B2.2: explicitly enable all three read flags');
  const require = createRequire(resolve(root, 'package.json'));
  const nuxt = require.resolve('nuxt/package.json');
  requireValue(JSON.parse(readFileSync(nuxt)).version === '4.4.2', 'B2.2: install the pinned Nuxt version');
  const { loadNuxtConfig } = await import(pathToFileURL(createRequire(nuxt).resolve('@nuxt/kit')).href);
  const config = await loadNuxtConfig({ cwd: root, rcFile: false, globalRc: false, dotenv: false, envName: 'production' });
  requireValue(realpathSync.native(config._nuxtConfigFile) === resolve(root, 'nuxt.config.ts'), 'B2.2: wrong effective config');
  const result = new Map();
  for (const registration of config.nitro?.handlers ?? []) {
    const path = registration.route?.replace(/:([a-z_]+)/g, '{$1}');
    const expected = paths.get(path);
    requireValue(expected && registration.method === 'get' && !result.has(path), `B2.2: invalid or duplicate registration ${path}`);
    const handler = relative(root, realpathSync.native(registration.handler)).replaceAll('\\', '/');
    requireValue(handler === expected, `B2.2: incorrect handler for ${path}`);
    const blob = gitBlob(readFileSync(resolve(root, handler)));
    requireValue(blob === git('rev-parse', `HEAD:${handler}`), `B2.2: handler differs from Git for ${path}`);
    result.set(path, { method: 'get', path, handler, blob });
  }
  requireValue(result.size === paths.size, 'B2.2: incomplete Nitro route registration');
  return [...result.values()];
}
