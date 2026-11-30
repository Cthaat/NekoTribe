import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const read = file => JSON.parse(readFileSync(file, 'utf8'));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const methods = new Set(['get', 'post', 'patch', 'delete']);
const blobId = /^[a-f0-9]{40}$/;
const safePath = /^[A-Za-z0-9_./@+\[\]-]+$/;
export const routeKey = 'strictFourTreeDefault225AndFullCandidate233ExactlyEight';
export const artifactKey = 'bothHistoricalUnionsAndSqlVersusPlanDigestsVerified';
export const dbaKey = 'firstApplyThreeRepeatAppliesZeroAndHistoryIdentical';
const nuxtProbe = fileURLToPath(new URL('./discover-nuxt.mjs', import.meta.url));

function child(command, args, cwd) {
  return execFileSync(command, args, { cwd, timeout: 60_000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1024 * 1024 });
}

function catalog(root, pin, scope) {
  const { path } = pin.catalogs[scope];
  const bytes = readFileSync(join(root, path));
  if (sha256(bytes) !== pin.artifacts[path]) throw new Error('Migration catalog digest differs');
  return JSON.parse(bytes);
}

export function verifyMigrationArtifacts(root, pin) {
  const assembly = 'specifications/drafts/b23/assemble-candidate.mjs';
  const scopes = Object.entries(pin.catalogs);
  const legacy = new Map();
  const newSteps = new Map();
  return scopes.length === 2 && scopes.every(([scope, pinned]) => {
    const expected = catalog(root, pin, scope);
    const regenerated = child(process.execPath, [assembly, 'catalog', root, scope], root);
    const receipt = JSON.parse(child(process.execPath, [assembly, 'ledger', root, scope], root));
    const plan = JSON.parse(child(process.execPath, ['scripts/b23-migrate-db.mjs', scope, '--plan'], root));
    const checks = plan.plan.flatMap(feature => feature.steps);
    if (plan.mode !== 'offline-plan' || checks.length !== 3 || receipt.newSteps.length !== 3 ||
        !isDeepStrictEqual(expected, JSON.parse(regenerated)) ||
        receipt.historicalCount !== pinned.historical || receipt.projectedCount !== pinned.count ||
        Object.keys(expected.migrationChecksums).length !== pinned.count) return false;
    for (const [id, checksum] of Object.entries(receipt.historical)) {
      if (expected.migrationChecksums[id] !== checksum || (legacy.has(id) && legacy.get(id) !== checksum)) return false;
      legacy.set(id, checksum);
    }
    return receipt.newSteps.every(({ id, checksum, sqlSha256 }) => {
      const step = expected.feature.steps.find(item => item.id === id);
      if (!step || sha256(step.sql) !== sqlSha256 || expected.sqlSha256[id] !== sqlSha256 ||
          expected.migrationChecksums[id] !== checksum || sqlSha256 === checksum ||
          !checks.some(item => item.id === id && item.checksum === checksum) ||
          (newSteps.has(id) && newSteps.get(id) !== checksum)) return false;
      newSteps.set(id, checksum);
      return true;
    });
  }) && newSteps.size === 3;
}

export function verifyDbaProof(proof, root, pin) {
  const databases = proof?.databases;
  if (!Array.isArray(databases) || databases.length !== 2) return undefined;
  const versions = new Set(databases.map(db => db.oracle));
  const identities = new Set(databases.map(db => db.identity));
  if (!versions.has('19c') || !versions.has('23-free') || identities.size !== 2 ||
      databases.some(db => typeof db.identity !== 'string' || !db.identity)) return false;
  return databases.every(db => {
    if (!Object.hasOwn(pin.catalogs, db.scope)) return false;
    const expected = catalog(root, pin, db.scope);
    const after = { ...db.before };
    const steps = expected.feature.steps;
    const ids = steps.map(step => step.id);
    const ownScope = pin.catalogs[db.scope];
    if (!db.before || db.catalogSha256 !== pin.artifacts[ownScope.path] || !db.after || !db.afterRepeat ||
        !isDeepStrictEqual(db.applied, ids) || !isDeepStrictEqual(db.appliedRepeat, []) ||
        !isDeepStrictEqual(db.checkReady, ids)) return false;
    for (const [id, checksum] of Object.entries(db.before)) {
      if (!Object.hasOwn(expected.migrationChecksums, id) || expected.migrationChecksums[id] !== checksum || ids.includes(id)) return false;
    }
    for (const id of ids) after[id] = expected.migrationChecksums[id];
    return isDeepStrictEqual(db.after, after) && isDeepStrictEqual(db.afterRepeat, after);
  });
}

function actualRoutes(routes, checkout, head) {
  if (!Array.isArray(routes)) return undefined;
  const discovered = new Set();
  for (const { method, path, handler, blob } of routes) {
    if (typeof path !== 'string' || !methods.has(method?.toLowerCase()) || typeof handler !== 'string' ||
        !safePath.test(handler) || handler.startsWith('/') || handler.split('/').some(part => part === '..') ||
        !blobId.test(blob)) return undefined;
    const normalized = path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    const operation = `${method.toUpperCase()} ${normalized}`;
    if (discovered.has(operation) || child('git', ['rev-parse', '--verify', `${head}:${handler}`], checkout).toString().trim() !== blob) return undefined;
    discovered.add(operation);
  }
  return discovered;
}

function passedGate(gate, count) {
  return gate?.operations === count && gate.schemaGaps === 0 && gate.contractExit === 0 && gate.parityExit === 0;
}

export function verifyRouteProof(proof, pins, request, authorityRoot, candidateRoot) {
  if (!proof?.formal || !proof.off || !proof.on) return undefined;
  const stack = request.target;
  const { head, tree } = pins.candidates[stack];
  const formal = Object.fromEntries(Object.entries(pins.formal).map(([name, pin]) => [name, { head: pin.head, tree: pin.tree }]));
  if (!passedGate(proof.formal, 225) || !isDeepStrictEqual(proof.formal.trees, formal) ||
      !passedGate(proof.off, 225) || !passedGate(proof.on, 233) ||
      [proof.off, proof.on].some(mode => mode.head !== head || mode.tree !== tree) ||
      typeof proof.off.deploymentReceipt !== 'string' || !proof.off.deploymentReceipt ||
      proof.off.deploymentReceipt === proof.on.deploymentReceipt ||
      proof.on.deploymentReceipt !== request.deploymentReceipts[stack]) return false;
  const api = read(join(authorityRoot, pins.authority.api));
  const wanted = new Set(Object.entries(api.paths).flatMap(([path, item]) =>
    Object.keys(item).filter(method => methods.has(method)).map(method => `${method.toUpperCase()} ${path}`)));
  const directory = join(candidateRoot, stack);
  function routesFor(mode) {
    const recorded = proof[mode].routes;
    if (recorded !== undefined || stack !== 'nuxt') return recorded;
    const actual = JSON.parse(child(process.execPath, [
      nuxtProbe, directory, join(authorityRoot, pins.authority.api), mode,
    ], directory));
    if (actual.head !== head || actual.tree !== tree || actual.mode !== mode) return null;
    return actual.routes;
  }
  const off = actualRoutes(routesFor('off'), directory, head);
  const on = actualRoutes(routesFor('on'), directory, head);
  return off?.size === 0 && wanted.size === 8 && isDeepStrictEqual(on, wanted);
}
