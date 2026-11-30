import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { artifactKey, dbaKey, routeKey, verifyDbaProof, verifyMigrationArtifacts, verifyRouteProof } from './rollout-checks.mjs';

const stacks = ['nuxt', 'go', 'rust'];
const routeCase = 'knowledge-doc-rolling-compatibility';
const migrationCase = 'knowledge-doc-migration-readiness';
const token = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(value);
const trialId = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const read = file => JSON.parse(readFileSync(file, 'utf8'));

function eligible(request, site, pins) {
  const chosen = request.case === migrationCase && request.target === 'joint' ? stacks :
    request.case === routeCase && stacks.includes(request.target) ? [request.target] : [];
  return request.protocol === 'b23-observation/1' && request.group === 'rollout' &&
    trialId(request.trial) && request.authority === pins.authority.head &&
    request.migration === pins.migration.head && site.isolated === true &&
    token(site.binding) && site.binding === request.siteBinding && chosen.length > 0 &&
    Object.keys(request.heads).length === chosen.length &&
    (request.target !== 'joint' || (token(site.jointBinding) && request.jointBinding === site.jointBinding)) &&
    chosen.every(stack => request.heads[stack] === pins.candidates[stack]?.head &&
      token(request.deploymentReceipts[stack]) &&
      request.deploymentReceipts[stack] === site.deployments?.[stack]?.receipt);
}

function invokeCollector(request, config, root) {
  const executable = config?.collector;
  if (typeof executable !== 'string' || !isAbsolute(executable)) return;
  try {
    if (!lstatSync(executable).isFile() || realpathSync(executable) !== executable) return;
    const digest = createHash('sha256').update(readFileSync(executable)).digest('hex');
    if (digest !== config.collectorSha256) return;
    spawnSync(executable, [], { input: JSON.stringify(request) + '\n',
      stdio: ['pipe', 'ignore', 'ignore'], cwd: root, shell: false, timeout: 900_000 });
  } catch {
    // Other independently recorded sources may still have valid receipts.
  }
}

function sourceReport(root, source, binding, request) {
  if (!root || !/^[a-z][a-z-]*$/.test(source)) return undefined;
  const file = join(root, request.trial + '.' + source + '.json');
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 256 * 1024) return undefined;
  const proof = read(file);
  return proof.protocol === 'b23-rollout-witness/1' && proof.source === source &&
    isDeepStrictEqual(proof.request, request) && proof.binding === binding &&
    token(proof.receipt) && proof.complete === true ? proof : undefined;
}

function collect(request, site, pins) {
  if (!eligible(request, site, pins) || !Array.isArray(request.measurements)) return {};
  const migration = process.env.B23_MIGRATION_TREE;
  const authority = process.env.B23_AUTHORITY_TREE;
  const candidates = process.env.B23_CANDIDATE_TREES;
  let root;
  if (typeof site.rollout?.witnessDir === 'string' && isAbsolute(site.rollout.witnessDir)) {
    try {
      root = realpathSync(site.rollout.witnessDir);
    } catch {
      // Offline artifact evidence is independent of the on-site witnesses.
    }
  }
  if (root) invokeCollector(request, site.rollout, root);
  const evidence = {};
  for (const { source, key } of request.measurements) {
    const binding = request.sourceBindings[source];
    if (!token(binding) || binding !== site.sourceBindings?.[source] || !token(key)) continue;
    try {
      if (source === 'artifact' && key === artifactKey && request.case === migrationCase) {
        const startedAt = new Date().toISOString();
        const value = verifyMigrationArtifacts(migration, pins.migration);
        evidence.artifact = { binding, trial: request.trial, complete: true, receipt: 'artifact:' + randomUUID(),
          startedAt, finishedAt: new Date().toISOString(), values: { [key]: value } };
        continue;
      }
      const report = sourceReport(root, source, binding, request);
      if (!report) continue;
      const value = source === 'routes' && key === routeKey ? verifyRouteProof(report.proof, pins, request, authority, candidates, {
        off: site.rollout?.compatibleDisabled?.[request.target], on: site.deployments?.[request.target],
      }) :
        source === 'dba' && key === dbaKey ? verifyDbaProof(report.proof, migration, pins.migration) : report.values?.[key];
      if (typeof value !== 'boolean') continue;
      evidence[source] ??= { binding, trial: request.trial, complete: true, receipt: report.receipt,
        startedAt: report.startedAt, finishedAt: report.finishedAt, values: {} };
      evidence[source].values[key] = value;
    } catch {
      // A missing or invalid private witness leaves this measurement absent.
    }
  }
  return evidence;
}

const request = JSON.parse(readFileSync(0, 'utf8'));
let evidence = {};
try {
  evidence = collect(request, read(process.env.B23_SITE_FILE), read(process.env.B23_CANDIDATES_FILE));
} catch {
  // Keep private paths and command diagnostics out of the shared response.
}
process.stdout.write(JSON.stringify({ binding: request,
  status: Object.keys(evidence).length ? 'observed' : 'blocked', evidence }) + '\n');
