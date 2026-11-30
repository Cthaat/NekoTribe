import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [checkout, openapi, mode] = process.argv.slice(2);
if (!checkout || !openapi || !['off', 'on'].includes(mode)) {
  throw new Error('Usage: node discover-nuxt.mjs CHECKOUT DRAFT_OPENAPI off|on');
}
const root = resolve(checkout);
const modules = join(root, 'node_modules');
const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
for (const flag of ['TRANSLATION', 'POST_SUMMARY', 'CHANNEL_DIGEST', 'GROUP_DOCS']) {
  process.env['NEKO_NUXT_B23_' + flag + '_DRAFT'] = mode === 'on' ? '1' : '0';
}
const { loadNuxtConfig } = await import(pathToFileURL(join(modules, '@nuxt/kit/dist/index.mjs')));
const { scanHandlers } = await import(pathToFileURL(join(modules, 'nitropack/dist/core/index.mjs')));
const config = await loadNuxtConfig({ cwd: root, dotenv: false, globalRc: false, rcFile: false });
const scanned = await scanHandlers({
  options: { ...config.nitro, scanDirs: [resolve(root, 'server')], ignore: [] },
  logger: console,
});
const paths = new Set(Object.keys(JSON.parse(readFileSync(openapi, 'utf8')).paths));
const head = git('rev-parse', 'HEAD');
const tree = git('rev-parse', 'HEAD^{tree}');
const routes = [...scanned, ...(config.nitro?.handlers ?? [])].flatMap(item => {
  if (!paths.has(item.route?.replace(/:([A-Za-z0-9_]+)/g, '{$1}'))) return [];
  const file = resolve(root, item.handler);
  const handler = relative(root, file).replaceAll('\\', '/');
  if (handler.startsWith('../')) throw new Error('Unexpected handler outside the checkout');
  const bytes = readFileSync(file);
  const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  if (blob !== git('rev-parse', `${head}:${handler}`)) throw new Error('Discovered handler differs from the candidate');
  return [{ method: item.method?.toUpperCase() ?? null, path: item.route, handler, blob }];
});
process.stdout.write(JSON.stringify({ head, tree, mode, routes }) + '\n');
