#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = dirname(fileURLToPath(import.meta.url));
const readJson = name => JSON.parse(readFileSync(join(dir, name), 'utf8'));

const openapi = readJson('openapi.json');
const migration = readJson('migration.json');
const vectors = readJson('ssrf-vectors.json');
const scenarios = readJson('scenarios.json');
const contract = readFileSync(join(dir, 'contract.md'), 'utf8');

assert.equal(openapi['x-review-state'], 'draft');
const paths = Object.keys(openapi.paths);
for (const required of [
  '/api/v2/push/subscriptions',
  '/api/v2/push/subscriptions/{id}',
  '/api/v2/notifications/preferences',
  '/api/v2/posts/threads',
  '/api/v2/posts/{id}/thread',
  '/api/v2/lists',
  '/api/v2/lists/{id}',
  '/api/v2/lists/{id}/members/{userId}',
  '/api/v2/lists/{id}/timeline',
  '/api/v2/account/exports',
  '/api/v2/account/exports/latest',
  '/api/v2/account/exports/{id}',
  '/api/v2/account/exports/{id}/download'
]) {
  assert(paths.includes(required), `Missing OpenAPI path: ${required}`);
  assert(contract.includes(required), `Missing path in contract.md: ${required}`);
}

const job = openapi.components.schemas.ExportJob;
const subscription = openapi.components.schemas.PushSubscription;
assert.deepEqual(subscription.properties.platform.enum, ['web_push', 'fcm', 'apns']);
assert.equal(subscription.additionalProperties, false);
for (const sensitive of ['deviceToken', 'keys', 'p256dh', 'auth', 'authSecret']) {
  assert(!Object.hasOwn(subscription.properties, sensitive));
}
const registration = openapi.components.schemas.PushRegistration.oneOf;
assert.equal(registration[0].properties.platform.default, 'web_push');
assert.equal(registration[1].oneOf[0].properties.deviceToken.pattern, '^[A-Za-z0-9_:-]{1,4000}$');
assert.equal(registration[1].oneOf[1].properties.deviceToken.pattern, '^[a-fA-F0-9]{64}$');
assert.deepEqual(job.properties.status.enum, ['pending', 'running', 'ready', 'expired', 'failed']);
assert.deepEqual(job.properties.errorCode.enum, ['EXPORT_FAILED', null]);
for (const key of ['errorCode', 'failedAt']) {
  assert(job.required.includes(key));
  assert.deepEqual(job.properties[key].type, ['string', 'null']);
}
for (const suffix of ['', '/latest', '/{id}']) {
  const path = openapi.paths['/api/v2/account/exports' + suffix];
  assert.equal((path.get ?? path.post).responses['200'].$ref, '#/components/responses/ExportJob');
}
assert.equal(migration.state, 'draft-only');
assert(migration.steps.length >= 6);

const decodeB64Url = value => {
  assert(/^[A-Za-z0-9_-]+$/.test(value), 'Key must be unpadded base64url');
  const padded = value + '='.repeat((4 - (value.length % 4)) % 4);
  return Buffer.from(padded.replaceAll('-', '+').replaceAll('_', '/'), 'base64');
};

const p256dh = decodeB64Url(vectors.validKeys.p256dh);
assert.equal(p256dh.length, 65, 'p256dh vector must decode to 65 bytes');
assert.equal(p256dh[0], 0x04, 'p256dh vector must start with 0x04');
const auth = decodeB64Url(vectors.validKeys.auth);
assert.equal(auth.length, 16, 'auth vector must decode to 16 bytes');
assert(vectors.invalidEndpoints.length >= 15);
assert.equal(scenarios.limits.maxPushSubscriptionsPerUser, 10);
assert.equal(scenarios.limits.maxThreadPosts, 25);
assert.equal(scenarios.limits.maxListsPerUser, 20);
assert.equal(scenarios.limits.maxMembersPerList, 200);
assert.equal(scenarios.limits.maxActiveExportsPerUser, 1);
assert.equal(scenarios.limits.exportTtlSeconds, 86400);

console.log(JSON.stringify({
  ok: true,
  paths: paths.length,
  migrationSteps: migration.steps.length,
  validEndpoints: vectors.validEndpoints.length,
  invalidEndpoints: vectors.invalidEndpoints.length,
  quietHoursCases: scenarios.quietHoursCases.length
}));
