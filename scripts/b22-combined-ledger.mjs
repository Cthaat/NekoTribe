import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const b21Digest = '70c02725476b667e0e8232cbf5966fc40c4657442ddde5486ddef2e433f3e3ad';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const lineOrder = ([a], [b]) => a < b ? -1 : a > b ? 1 : 0;
const [b21Path, planPath, ...extra] = process.argv.slice(2);
if (!b21Path || extra.length) throw new Error('Usage: node scripts/b22-combined-ledger.mjs B21_CATALOG [COMBINED_PLAN]');

const b21Bytes = readFileSync(b21Path);
if (hash(b21Bytes) !== b21Digest) throw new Error('B2.1 catalog digest mismatch');
const b21 = JSON.parse(b21Bytes);
const b22 = JSON.parse(readFileSync(new URL('../specifications/requirements/call-history-schema-catalog.json', import.meta.url)));
if (JSON.stringify(b21.ledger) !== JSON.stringify(b22.ledger)) throw new Error('Ledger definitions differ');

const left = new Map(Object.entries(b21.migrationChecksums));
const right = new Map(Object.entries(b22.migrationChecksums));
const combined = new Map(left);
let common = 0;
for (const [id, checksum] of right) {
  if (left.has(id)) {
    if (left.get(id) !== checksum) throw new Error(`Conflicting historical checksum: ${id}`);
    common++;
  } else if (!id.startsWith('b22-')) {
    throw new Error(`Unexpected B2.2-only migration: ${id}`);
  }
  combined.set(id, checksum);
}
for (const id of left.keys()) {
  if (!right.has(id) && !id.startsWith('t28-') && !id.startsWith('b21-post-')) {
    throw new Error(`Unexpected B2.1-only migration: ${id}`);
  }
}
if (common !== 64 || left.size !== 72 || right.size !== 72 || combined.size !== 80) {
  throw new Error('Unexpected B2.1/B2.2 migration counts');
}

const entries = [...combined].sort(lineOrder);
if (planPath) {
  const plan = JSON.parse(readFileSync(planPath));
  if (plan.mode !== 'offline-plan' || !Array.isArray(plan.plan)) throw new Error('Expected an offline migration plan');
  const steps = plan.plan.flatMap(group => group.steps);
  if (steps.length !== combined.size || new Set(steps.map(step => step.id)).size !== combined.size) {
    throw new Error('Combined plan contains missing, unexpected or duplicate IDs');
  }
  for (const { id, checksum } of steps) {
    if (!combined.has(id) || combined.get(id) !== checksum) throw new Error(`Combined plan mismatch: ${id}`);
  }
}
const canonical = entries.map(([id, checksum]) => `${id}\t${checksum}\n`).join('');
const sha256 = hash(canonical);
if (sha256 !== 'a42ea01611d3ff00c3bc666242b2785999c1b273ff574a4211d5d5541c6705d3') {
  throw new Error('Combined ledger digest mismatch');
}
console.log(JSON.stringify({ common, onlyB21: left.size - common, onlyB22: right.size - common,
  combined: combined.size, sha256, migrationChecksums: Object.fromEntries(entries) }, null, 2));
