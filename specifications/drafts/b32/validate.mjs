#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const readJson = name => JSON.parse(readFileSync(join(dir, name), 'utf8'));

const openapi = readJson('openapi.json');
const vectors = readJson('etag-vectors.json');
const scenarios = readJson('scenarios.json');

assert.equal(openapi['x-review-state'], 'draft');
assert(Object.keys(openapi.paths).includes('/api/v2/public/og-meta'));
assert.equal(vectors.contractEpoch, 'b32v1');

for (const vec of vectors.vectors) {
  const ordered = {};
  for (const key of vectors.fieldOrder) ordered[key] = vec.payload[key];
  const canonical = JSON.stringify(ordered);
  assert.equal(canonical, vec.canonicalJson, vec.name);
  const hex16 = createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
  assert.equal(hex16, vec.sha256Hex16, vec.name);
  for (const backend of ['nuxt', 'go', 'rust']) {
    assert.equal(vec.etags[backend], `"${backend}-${vectors.contractEpoch}-${hex16}"`);
  }
  assert.notEqual(vec.etags.nuxt, vec.etags.go);
  assert.notEqual(vec.etags.go, vec.etags.rust);
  assert.notEqual(vec.etags.nuxt, vec.etags.rust);
}

console.log(JSON.stringify({ ok: true, vectors: vectors.vectors.length, scenarios: scenarios.cases.length }));
