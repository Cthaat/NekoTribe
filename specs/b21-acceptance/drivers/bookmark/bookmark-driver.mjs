#!/usr/bin/env node
import { CASES } from './bookmark-cases.mjs';
import { Blocked, Failed, BookmarkObservation, token } from './bookmark-io.mjs';

const sha = (value, length) => typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value);
const sources = new Set(['http','oracle','dml','control']);

function valid(req) {
  return req?.protocol === 'b21-observation/1' && req.group === 'bookmark' &&
    CASES.has(req.case) && ['nuxt','go','rust'].includes(req.target) &&
    token(req.run) && token(req.trial) && token(req.siteBinding) && Number.isFinite(Date.parse(req.openedAt)) &&
    sha(req.authority, 40) && sha(req.vectorSha256, 64) && sha(req.heads?.[req.target], 40) &&
    token(req.deploymentReceipts?.[req.target]) && req.sourceBindings && Array.isArray(req.measurements) &&
    req.measurements.length > 0 && req.measurements.length <= 12 &&
    req.measurements.every(m => sources.has(m?.source) && token(req.sourceBindings[m.source]) &&
      typeof m.key === 'string' && /^[A-Za-z][a-zA-Z0-9]{0,63}$/.test(m.key));
}

async function input() {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 64 * 1024) throw new Blocked('oversized request');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

let req;
try {
  req = await input();
  if (!valid(req)) throw new Blocked('invalid bookmark trial binding');
  const observation = await BookmarkObservation.open(req);
  try {
    await CASES.get(req.case)(observation);
  } catch (error) {
    if (!(error instanceof Blocked) && !(error instanceof Failed)) throw error;
    observation.missing.push('case-fixture');
  }
  process.stdout.write(JSON.stringify(await observation.finish()) + '\n');
} catch {
  // Configuration paths, credentials, response bodies and infrastructure
  // errors are private. The integrating runner keeps the trial BLOCKED.
  process.stdout.write(JSON.stringify({ binding: valid(req) ? req : null, status: 'blocked' }) + '\n');
}
