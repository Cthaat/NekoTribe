#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const token = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(value);
const trialId = value => typeof value === 'string' && /^[a-f0-9-]{36}$/.test(value);
const read = path => JSON.parse(readFileSync(path, 'utf8'));

function requestWitnesses(request, config, root) {
  const executable = config?.collector;
  if (typeof executable !== 'string' || !isAbsolute(executable)) return;
  try {
    if (!lstatSync(executable).isFile() || realpathSync(executable) !== executable) return;
    const digest = createHash('sha256').update(readFileSync(executable)).digest('hex');
    if (digest !== config.collectorSha256) return;
    spawnSync(executable, [], { input: JSON.stringify(request) + '\n',
      stdio: ['pipe', 'ignore', 'ignore'], cwd: root, shell: false, timeout: 1_100_000 });
  } catch {
    // Reports from independently completed observations can still be read.
  }
}

function collect(request, site, pins) {
  const target = request?.target;
  if (request?.protocol !== 'b22-observation/1' || request.group !== 'rollout' ||
      request.case !== 'rollout-durable-witness' || !trialId(request.trial) ||
      !['nuxt', 'go', 'rust'].includes(target) || request.authority !== pins.authority.head ||
      request.heads?.[target] !== pins.candidates[target].head ||
      request.deploymentReceipts?.[target] !== site.deployments?.[target]?.receipt ||
      site.isolated !== true || !token(site.binding) || site.binding !== request.siteBinding) return {};

  const directory = site.rollout?.witnessDir;
  if (typeof directory !== 'string' || !isAbsolute(directory)) return {};
  const root = realpathSync(directory);
  requestWitnesses(request, site.rollout, root);
  const evidence = {};
  for (const { source, key } of request.measurements) {
    if (!/^[a-z][a-z-]*$/.test(source) || !token(key)) continue;
    const binding = request.sourceBindings?.[source];
    if (!token(binding) || binding !== site.sourceBindings?.[source]) continue;
    try {
      const file = join(root, request.trial + '.' + source + '.json');
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > 256 * 1024) continue;
      const report = read(file);
      if (report.protocol !== 'b22-rollout-witness/1' || report.source !== source ||
          !isDeepStrictEqual(report.request, request) || report.binding !== binding ||
          !token(report.receipt) || report.complete !== true) continue;
      const value = report.values?.[key];
      if (typeof value !== 'boolean' &&
          !(Array.isArray(value) && value.length === 2 && value.every(Number.isSafeInteger))) continue;
      evidence[source] ??= { binding, trial: request.trial, complete: true, receipt: report.receipt,
        startedAt: report.startedAt, finishedAt: report.finishedAt, values: {} };
      evidence[source].values[key] = value;
    } catch {
      // Each unavailable source stays missing without discarding the other reports.
    }
  }
  return evidence;
}

const request = JSON.parse(readFileSync(0, 'utf8'));
let evidence = {};
try {
  evidence = collect(request, read(process.env.B22_SITE_FILE), read(process.env.B22_CANDIDATES_FILE));
} catch {
  // Keep private configuration details out of the shared reply.
}
process.stdout.write(JSON.stringify({ binding: request,
  status: Object.keys(evidence).length ? 'observed' : 'blocked', evidence }) + '\n');
