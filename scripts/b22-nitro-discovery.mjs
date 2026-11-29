import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const candidate = '9e283c5259b6c8d9ff1b42c59e70063bdcae13dc';
const schemaPath = 'server/database/schema-definition.mjs';
const enabledSchema = '8077d7f3296746f2cf324550765bd119bac3ba59';
const expected = new Map([
  ['/api/v2/chat/messages/search', 'b6cef7a83749438f5c7cf45fb7634237af7b78e9'],
  ['/api/v2/chat/channels/{channel_id}/messages/{message_id}/thread', 'cefd435bdb607005bac520f77c302d65adb0a7cc'],
]);
const pending = '/api/v2/calls/history';
const [candidateTree, mode, ...extra] = process.argv.slice(2);
assert(candidateTree && (mode === 'off' || mode === 'on') && !extra.length,
  'Usage: node scripts/b22-nitro-discovery.mjs CANDIDATE_TREE off|on');
const root = realpathSync.native(candidateTree);
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trimEnd();
const blob = file => {
  const bytes = readFileSync(file);
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
};
assert.equal(git('rev-parse', 'HEAD'), candidate, 'Expected exact #206 candidate');
const enabled = mode === 'on';
const dirty = git('status', '--porcelain=v1', '--untracked-files=all');
assert(enabled ? dirty === ` M ${schemaPath}` : dirty === '', 'Unexpected candidate overlay');
const schema = blob(resolve(root, schemaPath));
assert.equal(schema, enabled ? enabledSchema : git('rev-parse', `HEAD:${schemaPath}`), 'Unexpected schema blob');

const flag = enabled ? '1' : '0';
process.env.NEKO_NUXT_CHAT_THREADS_DRAFT = flag;
process.env.NEKO_NUXT_CHAT_SEARCH_DRAFT = flag;
const require = createRequire(resolve(root, 'package.json'));
const packageFile = require.resolve('nuxt/package.json');
const nuxt = JSON.parse(readFileSync(packageFile)).version;
assert.equal(nuxt, '4.4.2', 'Install the candidate lockfile before discovery');
const { loadNuxtConfig } = await import(pathToFileURL(createRequire(packageFile).resolve('@nuxt/kit')).href);
const config = await loadNuxtConfig({ cwd: root, rcFile: false, globalRc: false, dotenv: false, envName: 'production' });
assert.equal(realpathSync.native(config._nuxtConfigFile), resolve(root, 'nuxt.config.ts'));

const spec = JSON.parse(readFileSync(new URL('../doc/v2.openapi.json', import.meta.url)));
const registrations = config.nitro?.handlers ?? [];
assert.equal(registrations.length, enabled ? expected.size : 0, 'Unexpected Nitro registry size');
const discovered = new Set();
const routes = registrations.map(registration => {
  const path = registration.route.replace(/:([a-z_]+)/g, '{$1}');
  const handler = relative(root, realpathSync.native(registration.handler)).replaceAll('\\', '/');
  assert.equal(registration.method, 'get', `Wrong method: ${path}`);
  assert(expected.has(path) && !discovered.has(path), `Unexpected or duplicate route: ${path}`);
  discovered.add(path);
  assert.equal(handler, spec.paths[path]?.get['x-implementation-source'], `Wrong handler: ${path}`);
  const digest = blob(resolve(root, handler));
  assert.equal(digest, git('rev-parse', `HEAD:${handler}`), `Worktree handler differs from Git: ${path}`);
  assert.equal(digest, expected.get(path), `Unexpected handler blob: ${path}`);
  return { method: 'GET', path, handler, gitBlob: digest };
});
console.log(JSON.stringify({
  candidate, mode, schema, nuxt, routes, complete: false,
  missing: enabled ? [`GET ${pending}`] : [],
}));
