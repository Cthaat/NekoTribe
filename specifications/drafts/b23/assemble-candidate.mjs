import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createCatalog } from './knowledge-docs-migrator.mjs';

const local = name => JSON.parse(readFileSync(new URL(name, import.meta.url)));
const pins = local('candidate-inputs.json');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const gitBlob = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const assert = (ok, message) => { if (!ok) throw new Error(message); };
const [command, input, mode, ...extra] = process.argv.slice(2);
assert(input && mode && !extra.length, 'Usage: observability FILE off|translation|full, or ledger|catalog REPO b21-b22|b13-b21-b22');

if (command === 'observability') {
  const pin = pins.observability;
  const operations = pin.candidate_operations[mode];
  assert(mode === 'off' || Array.isArray(operations), 'Unknown observability candidate mode');
  const bytes = readFileSync(input);
  assert(gitBlob(bytes) === pin.git_blob && sha(bytes) === pin.sha256, 'Observability base bytes differ');
  if (mode === 'off') {
    process.stdout.write(bytes);
  } else {
    const policy = JSON.parse(bytes);
    policy.aiOperations.push(...operations);
    process.stdout.write(JSON.stringify(policy, null, 2) + '\n');
  }
} else if (command === 'ledger' || command === 'catalog') {
  const scope = pins.combinations[mode];
  assert(scope && Array.isArray(scope.sources), 'Unknown historical ledger composition');
  const catalogs = scope.sources.map(name => {
    const pin = pins.catalogs[name];
    const bytes = execFileSync('git', ['-C', input, 'show', `${pin.commit}:${pin.path}`]);
    assert(gitBlob(bytes) === pin.git_blob && sha(bytes) === pin.sha256, 'Catalog bytes differ: ' + name);
    const catalog = JSON.parse(bytes);
    assert(Object.keys(catalog.migrationChecksums).length === pin.count, 'Catalog count differs: ' + name);
    return catalog;
  });
  const entries = new Map();
  const seen = new Map();
  for (const catalog of catalogs) {
    assert(JSON.stringify(catalog.ledger) === JSON.stringify(catalogs[0].ledger), 'Ledger definitions differ');
    for (const [id, checksum] of Object.entries(catalog.migrationChecksums)) {
      assert(!entries.has(id) || entries.get(id) === checksum, 'Historical checksum drift: ' + id);
      entries.set(id, checksum);
      seen.set(id, (seen.get(id) ?? 0) + 1);
    }
  }
  const ordered = [...entries].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  const canonical = ordered.map(([id, checksum]) => id + '\t' + checksum + '\n').join('');
  assert(entries.size === scope.count && sha(canonical) === scope.sha256, 'Historical ledger union drift');
  assert([...seen.values()].filter(count => count === catalogs.length).length === scope.shared, 'Shared migration count differs');
  const historical = Object.fromEntries(ordered);
  const catalog = createCatalog(mode, historical);
  assert(JSON.stringify(catalog.ledger) === JSON.stringify(catalogs[0].ledger), 'Candidate ledger definition differs');
  const newSteps = catalog.feature.steps.map(({ id }) => ({
    id, sqlSha256: catalog.sqlSha256[id], checksum: catalog.migrationChecksums[id],
  }));
  const inherited = Object.fromEntries(scope.sources.map(name => {
    const pin = pins.catalogs[name];
    return [name, { commit: pin.commit, gitBlob: pin.git_blob, count: pin.count }];
  }));
  if (command === 'catalog') {
    process.stdout.write(JSON.stringify({ ...catalog, inherited, historicalSha256: scope.sha256 }, null, 2) + '\n');
  } else {
    process.stdout.write(JSON.stringify({
      scope: mode, sources: scope.sources, historicalCount: entries.size, shared: scope.shared,
      historicalSha256: scope.sha256, projectedCount: Object.keys(catalog.migrationChecksums).length,
      proposedSql: newSteps.map(({ id, sqlSha256 }) => ({ id, sqlSha256 })), historical, newSteps,
    }, null, 2) + '\n');
  }
} else {
  throw new Error('Unknown assembly command');
}
