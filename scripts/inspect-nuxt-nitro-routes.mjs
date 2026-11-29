import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const candidate = 'fa07e1004d072a62b0b76974495518c25364793b';
const authority = '037a5dc68c1a182f7186317b6c7d6aa91ca18c32';
const receiptBlob = 'b46e941958371874d69b97688dc0f74ce868c485';
const schema = {
  'server/database/schema-definition.mjs': 'd5c0a808e253bb88fc7ed501e7b4ef617ed6bbc06d0c668cab53203dfa303ca6',
  'server/database/schema.mjs': '9335ded9fb0293c43e44976d36be79b266851e7082f64939666f95e480c7bd3a'
};
const requiredFlags = {
  NEKO_NUXT_BOOKMARK_COLLECTIONS_DRAFT: '1',
  NEKO_NUXT_POST_REVISIONS_DRAFT: '1'
};
const validMethods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS', 'TRACE']);

function requireGate(condition, message) {
  if (!condition) throw new Error(message);
}

export function gitBlob(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function git(root, ...args) {
  return execFileSync('git', ['-c', `safe.directory=${root.replaceAll('\\', '/')}`, '-C', root, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function sourceBytes(root, source) {
  const file = resolve(root, source);
  requireGate(isInside(root, file), `Source outside candidate: ${source}`);
  requireGate(lstatSync(file).isFile() && realpathSync.native(file) === file,
    `Source is not a regular candidate file: ${source}`);
  return Buffer.from(readFileSync(file, 'utf8').replaceAll('\r\n', '\n'));
}

function isInside(root, file) {
  const path = relative(root, file);
  return !!path && !isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`);
}

function routePath(route) {
  requireGate(typeof route === 'string' && route.startsWith('/api/v2/'), 'Expected an explicit /api/v2 Nitro route');
  const segments = route.split('/').slice(1);
  const parameters = new Set();
  return '/' + segments.map(segment => {
    if (/^[A-Za-z0-9._-]+$/.test(segment) && segment !== '.' && segment !== '..') return segment;
    requireGate(/^:[A-Za-z_][A-Za-z0-9_]*$/.test(segment), `Unsupported Nitro route: ${route}`);
    const name = segment.slice(1);
    requireGate(!parameters.has(name), `Repeated route parameter: ${route}`);
    parameters.add(name);
    return `{${name}}`;
  }).join('/');
}

export function validateNitroHandlers(root, handlers, expected) {
  requireGate(Array.isArray(handlers), 'Missing effective nitro.handlers');
  const actual = new Map();
  for (const entry of handlers) {
    requireGate(entry && !entry.middleware && typeof entry.method === 'string' &&
      validMethods.has(entry.method.toUpperCase()), 'Expected an explicit Nitro HTTP method');
    const method = entry.method.toUpperCase();
    const path = routePath(entry.route);
    const key = `${method} ${path}`;
    requireGate(!actual.has(key), `Duplicate Nitro registration: ${key}`);
    requireGate(Object.hasOwn(expected, key), `Unexpected Nitro registration: ${key}`);
    requireGate(typeof entry.handler === 'string' && isAbsolute(entry.handler) && isInside(root, entry.handler),
      `Handler outside candidate: ${key}`);
    const handler = relative(root, entry.handler).split(sep).join('/');
    requireGate(handler === expected[key].nitroHandler, `Wrong Nitro handler: ${key}`);
    const blob = gitBlob(sourceBytes(root, handler));
    requireGate(blob === expected[key].gitBlob, `Wrong Nitro handler blob: ${key}`);
    actual.set(key, { method, path, handler, gitBlob: blob });
  }
  for (const key of Object.keys(expected)) {
    requireGate(actual.has(key), `Missing Nitro registration: ${key}`);
  }
  return [...actual.keys()].sort().map(key => actual.get(key));
}

export function requireDraftFlags(env) {
  for (const [name, value] of Object.entries(requiredFlags)) {
    requireGate(env[name] === value, `Explicit Nuxt discovery requires ${name}=${value}`);
  }
}

export async function inspectNuxtNitroRoutes({ candidateRoot, receiptPath }) {
  requireDraftFlags(process.env);
  const root = realpathSync.native(candidateRoot);
  requireGate(realpathSync.native(git(root, 'rev-parse', '--show-toplevel')) === root,
    'Candidate must be a Git worktree root');
  requireGate(git(root, 'rev-parse', 'HEAD') === candidate, 'Unexpected frozen Nuxt candidate');
  for (const source of ['nuxt.config.ts', 'package.json', 'yarn.lock']) {
    requireGate(gitBlob(sourceBytes(root, source)) === git(root, 'rev-parse', `${candidate}:${source}`),
      `Frozen candidate source drift: ${source}`);
  }
  for (const [source, digest] of Object.entries(schema)) {
    requireGate(createHash('sha256').update(sourceBytes(root, source)).digest('hex') === digest,
      `Frozen authority schema drift: ${source}`);
  }
  const receipt = readFileSync(receiptPath);
  requireGate(gitBlob(receipt) === receiptBlob, 'Unexpected frozen gate receipt');
  const { explicit } = JSON.parse(receipt);
  requireGate(explicit?.authority === authority && explicit.nuxtCandidate === candidate &&
    explicit.operations === 232 && explicit.nativeOptInRouteKeysPresent === 7 &&
    Object.keys(explicit.routes).length === 7, 'Unexpected explicit gate scope');
  for (const { nitroHandler, gitBlob: expectedBlob } of Object.values(explicit.routes)) {
    requireGate(git(root, 'rev-parse', `${candidate}:${nitroHandler}`) === expectedBlob,
      `Frozen handler differs from gate receipt: ${nitroHandler}`);
  }

  // Resolve the kit used by this candidate's installed Nuxt and evaluate the
  // actual config without loading application modules or starting Nitro.
  const requireCandidate = createRequire(resolve(root, 'package.json'));
  const requireNuxt = createRequire(requireCandidate.resolve('nuxt/package.json'));
  const { loadNuxtConfig } = await import(pathToFileURL(requireNuxt.resolve('@nuxt/kit')).href);
  const config = await loadNuxtConfig({ cwd: root, rcFile: false, globalRc: false, dotenv: false, envName: 'production' });
  requireGate(realpathSync.native(config._nuxtConfigFile) === resolve(root, 'nuxt.config.ts'),
    'Nuxt did not load the frozen candidate configuration');
  const routes = validateNitroHandlers(root, config.nitro?.handlers, explicit.routes);
  return { candidate, authority, receiptBlob, flags: requiredFlags, schema, routes };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [candidateFlag, candidateRoot, receiptFlag, receiptPath, ...extra] = process.argv.slice(2);
    requireGate(candidateFlag === '--candidate' && candidateRoot && receiptFlag === '--receipt' && receiptPath &&
      extra.length === 0, 'Usage: node inspect-nuxt-nitro-routes.mjs --candidate PATH --receipt PATH');
    console.log(JSON.stringify(await inspectNuxtNitroRoutes({ candidateRoot, receiptPath })));
  } catch (error) {
    console.error(`Nuxt Nitro route discovery: ${error.message}`);
    process.exitCode = 1;
  }
}
