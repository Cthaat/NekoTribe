import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [workspaceArg, authorityArg, routesArg, scope] = process.argv.slice(2);
if (!workspaceArg || !authorityArg || !routesArg || !scope) {
  throw new Error('Usage: node compose-enabled-gate.mjs DISPOSABLE_FOUR_TREES AUTHORITY NUXT_ON_RECEIPT_OR_- SCOPE');
}
const workspace = realpathSync(workspaceArg);
const authority = realpathSync(authorityArg);
const nuxt = join(workspace, 'nuxt');
if (!existsSync(join(workspace, '.b23-disposable-gate'))) throw new Error('Missing disposable gate marker');
const pin = JSON.parse(readFileSync(new URL('../candidates.json', import.meta.url)));
const candidates = pin.candidateSets[scope];
if (!candidates) throw new Error('Unknown candidate catalog scope');
const git = (root, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
const read = (root, file) => JSON.parse(readFileSync(join(root, file), 'utf8'));
const json = value => JSON.stringify(value, null, 2) + '\n';
const sha = value => createHash('sha256').update(value).digest('hex');
const write = (root, path, bytes) => writeFileSync(join(root, path), bytes);
const methods = new Set(['get', 'post', 'patch', 'delete']);
const key = (method, path) => method.toUpperCase() + ' ' + path.replace(/:([\w]+)/g, '{$1}');
const expected = { flutter: pin.formal.flutter, ...candidates };
for (const [stack, identity] of Object.entries(expected)) {
  const directory = join(workspace, stack);
  if (realpathSync(directory) !== directory || !identity ||
      git(directory, 'rev-parse', 'HEAD') !== identity.head ||
      git(directory, 'rev-parse', 'HEAD^{tree}') !== identity.tree ||
      git(directory, 'status', '--porcelain', '--untracked-files=all')) {
    throw new Error('Disposable checkout does not match the selected candidate: ' + stack);
  }
}
if (git(authority, 'rev-parse', 'HEAD') !== pin.authority.head) throw new Error('Unexpected B2.3 authority');
const ledgerFile = 'specifications/parity.json';
const ledger = read(nuxt, ledgerFile);
const catalogPin = pin.tools.candidateTwoFactorCatalog;
const catalogEntry = ledger.sharedFiles.find(entry => entry.source.path === catalogPin.path);
const catalog = readFileSync(join(nuxt, catalogPin.path));
if (sha(catalog) !== catalogPin.sha256 || catalogEntry?.source.sha256 !== catalogPin.sha256) {
  throw new Error('Candidate two-factor provenance differs');
}
function syncTwoFactorCatalog() {
  for (const [stack, path] of Object.entries(catalogEntry.copies)) {
    if (!['go', 'rust', 'flutter'].includes(stack) ||
        path !== catalogPin.path.replace(/^specifications\//, 'contracts/')) throw new Error('Invalid catalog copy');
    write(join(workspace, stack), path, catalog);
  }
}
if (routesArg === '-') {
  syncTwoFactorCatalog();
  console.log(JSON.stringify({ mode: 'off', scope, twoFactorSha256: catalogPin.sha256 }));
  process.exit(0);
}
function authorityBytes(path) {
  const bytes = readFileSync(join(authority, path));
  if (sha(bytes) !== pin.authority.artifacts[path]) throw new Error('B2.3 authority bytes differ: ' + path);
  return bytes;
}
const draft = JSON.parse(authorityBytes(pin.authority.api));
const vector = JSON.parse(authorityBytes(pin.authority.vector));
const observed = JSON.parse(readFileSync(routesArg, 'utf8'));
if (observed.mode !== 'on' || observed.head !== candidates.nuxt.head ||
    observed.tree !== candidates.nuxt.tree || observed.routes?.length !== 8) {
  throw new Error('Missing native enabled route receipt for the candidate');
}
const handlers = new Map();
for (const { method, path, handler, blob } of observed.routes) {
  const operation = key(method, path);
  if (handlers.has(operation) || !/^server\/handlers\/[a-z0-9./-]+\.ts$/.test(handler) ||
      handler.split('/').includes('..') || !/^[0-9a-f]{40}$/.test(blob) ||
      git(nuxt, 'rev-parse', 'HEAD:' + handler) !== blob) throw new Error('Invalid registered handler: ' + operation);
  handlers.set(operation, handler);
}

// Keep all formal components intact. New component names and references are isolated together.
function namespaced(value) {
  if (Array.isArray(value)) return value.map(namespaced);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [
    name, name === '$ref' ? item.replace(/^#\/components\/([^/]+)\//, '#/components/$1/B23_') : namespaced(item),
  ]));
}
const apiFile = 'doc/v2.openapi.json';
const spec = read(nuxt, apiFile);
for (const [section, items] of Object.entries(draft.components)) {
  spec.components[section] ??= {};
  for (const [name, definition] of Object.entries(items)) {
    if (Object.hasOwn(spec.components[section], 'B23_' + name)) throw new Error('Candidate component already exists');
    spec.components[section]['B23_' + name] = namespaced(definition);
  }
}
const operations = [];
const routeInput = [];
for (const [path, item] of Object.entries(draft.paths)) {
  if (Object.hasOwn(spec.paths, path)) throw new Error('Candidate path already exists: ' + path);
  spec.paths[path] = namespaced(item);
  for (const [method, operation] of Object.entries(spec.paths[path])) {
    if (!methods.has(method)) continue;
    const id = key(method, path);
    const handler = handlers.get(id);
    if (!handler) throw new Error('Missing candidate registration: ' + id);
    operation['x-implementation-source'] = handler;
    operation.security = (operation.security ?? draft.security).map(scheme =>
      Object.fromEntries(Object.entries(scheme).map(([name, scopes]) => ['B23_' + name, scopes])));
    operations.push(id);
    routeInput.push({ path, method, handler });
  }
}
if (operations.length !== 8) throw new Error('Unexpected B2.3 operation set');

// Reuse the stock validator. The only added routes come from the bound Nitro receipt.
const validatorFile = 'scripts/contracts.mjs';
let validator = readFileSync(join(nuxt, validatorFile), 'utf8');
function at(anchor, text) {
  if (validator.split(anchor).length !== 2) throw new Error('Unexpected stock contracts validator');
  validator = validator.replace(anchor, text);
}
at('  for (const [key, { path, operation }] of inventory.operations) {',
  `  for (const { path, method, handler } of JSON.parse(read(resolve(projectRoot, 'doc/b23-gate-routes.json')))) {
    const key = operationKey(method, path);
    requireThat(inventory.operations.has(key) && !routes.has(key), \`Unexpected or duplicate candidate route: \${key}\`);
    requireThat(statSync(resolve(projectRoot, handler)).isFile(), \`Missing candidate handler: \${handler}\`);
    routes.set(key, handler);
  }
  for (const [key, { path, operation }] of inventory.operations) {`);

const specBytes = json(spec);
ledger.baseline.openapi.sha256 = sha(specBytes);
const definition = 'specifications/requirements/b23-acceptance-contract.md';
const scenarios = 'specifications/scenarios/b23-acceptance.json';
const scenarioId = 'B2.3-ACCEPTANCE';
const shared = {
  [definition]: authorityBytes('specifications/drafts/b23/contract.md').toString('utf8'),
  [scenarios]: json({ id: scenarioId, ...vector }),
};
for (const [path, bytes] of Object.entries(shared)) {
  if (ledger.sharedFiles.some(entry => entry.source.path === path)) throw new Error('Candidate shared file already exists');
  ledger.sharedFiles.push({
    source: { path, sha256: sha(bytes) },
    copies: Object.fromEntries(['go', 'rust', 'flutter'].map(stack => [stack, path.replace(/^specifications\//, 'contracts/')])),
  });
}
ledger.features.push({
  id: scenarioId, title: 'B2.3 AI reading and group knowledge', revision: vector.revision,
  review: 'reviewed', definition, operations, sourceFiles: [...handlers.values()],
  scenarios: [{ id: scenarioId, file: scenarios }],
  implementations: Object.fromEntries(['nuxt', 'go', 'rust'].map(stack => [stack, {
    state: 'in-progress', targetRevision: vector.revision, evidence: [],
    tasks: ['Run the fixed candidate on the isolated B2.3 acceptance server.'],
  }])),
  clientScope: {
    state: 'unreviewed', reason: 'Preserve existing client protocol and check the final candidate using the shared trial adapter.',
    tasks: ['Observe existing and capable clients.'],
  },
});
for (const [path, bytes] of Object.entries(shared)) {
  write(nuxt, path, bytes);
  for (const stack of ['go', 'rust', 'flutter']) {
    write(join(workspace, stack), path.replace(/^specifications\//, 'contracts/'), bytes);
  }
}
write(nuxt, apiFile, specBytes);
write(nuxt, validatorFile, validator);
write(nuxt, 'doc/b23-gate-routes.json', json(routeInput));
write(nuxt, ledgerFile, json(ledger));
syncTwoFactorCatalog();
console.log(JSON.stringify({ authority: pin.authority.head, openapiSha256: sha(specBytes), addedOperations: operations }));
