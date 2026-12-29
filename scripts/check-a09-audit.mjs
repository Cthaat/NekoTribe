#!/usr/bin/env node
// A09 source review snapshots (Nuxt also supplies Web). These are not test receipts.
// Go       6d0ac7db6db74c097e9b08171bd42296bae3ac3f
// Rust     b210c0c21bc7b8b9508fcc0ec6ed0e747aa3c50d
// Flutter  1f084677c81532df50eced5defd9da2c8a44de9b
//
// D1–D5 merge procedure:
// Keep the integration branch's baseline and unrelated records. Merge feature
// changes by id, union sourceFiles, match audits by source and shared files by
// source.path. Copy the new requirements and scenario files with their hashes.
// Re-read changed sources before retaining a decision. Never bulk re-pin hashes.
// Run this read-only check after merging. Changed paths are printed for review.
// Sync registered copies separately before running a workspace-wide parity check.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { checkParity } from './lib/parity.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const base = '33438fe63924b42abe135fd7c63b064ca87ef017';
const path = 'specifications/parity.json';
const before = JSON.parse(execFileSync('git', ['show', base + ':' + path], {
  cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024
}));
const current = JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'));
const report = checkParity({ projectRoot: root });
const features = new Map(current.features.map(feature => [feature.id, feature]));
const audits = new Map(current.sourceAudits.map(audit => [audit.source, audit]));
assert.equal(audits.size, current.sourceAudits.length, 'sourceAudits must be unique by path');
for (const feature of features.values()) assert.equal(feature.review, 'reviewed', feature.id);
for (const audit of audits.values()) assert.notEqual(audit.disposition, 'unreviewed', audit.source);

const reviewed = before.features.filter(feature => feature.review === 'unreviewed');
for (const { id } of reviewed) {
  const feature = features.get(id);
  assert.ok(feature?.reviewSummary?.trim() && feature.pendingVerification?.trim(), id);
}
const previousScope = new Set(before.features.flatMap(feature => feature.sourceFiles));
const counts = { mapped: {}, unmapped: {} };
for (const { source, disposition } of before.sourceAudits) {
  if (disposition !== 'unreviewed') continue;
  const audit = audits.get(source);
  assert.ok(audit, 'Missing audit for ' + source);
  const group = previousScope.has(source) ? counts.mapped : counts.unmapped;
  group[audit.disposition] = (group[audit.disposition] ?? 0) + 1;
}
const originalHashes = new Map(before.baseline.sources.map(entry => [entry.path, entry.sha256]));
const changed = current.baseline.sources.filter(entry => originalHashes.get(entry.path) !== entry.sha256);
const removed = [...originalHashes.keys()].filter(source => !current.baseline.sources.some(entry => entry.path === source));
console.log(JSON.stringify({
  base, reviewed: reviewed.length, counts, uniqueAuditPaths: audits.size,
  verifiedSources: current.baseline.sources.length, accepted: report.accepted, ready: report.ready,
  changedOrAddedSinceReview: changed.map(entry => entry.path), removedSinceReview: removed
}));
