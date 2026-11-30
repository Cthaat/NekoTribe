import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { isAbsolute, join } from 'node:path';
import { Observer, need } from '../../../b22-acceptance/drivers/shared/backend-io.mjs';
import { cacheCase, cases, makePlan, stacks } from './plan.mjs';
import { evaluate } from './evaluate.mjs';

const route = '/api/v2/ai/translate';
const now = () => new Date().toISOString();
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const pin = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const proofSources = ['redis', 'model', 'artifact', 'deployment', 'control', 'audit'];

async function authorityFiles(authority) {
  const path = 'specifications/drafts/b23/';
  const load = async name => {
    const relative = path + name;
    const bytes = await readFile(join(process.env.B23_AUTHORITY_TREE, relative));
    need(hash(bytes) === authority.artifacts[relative], 'authority digest mismatch');
    return bytes;
  };
  const [golden, vectors, template, rule] = await Promise.all([
    load('translation-cache-v1.json'), load('translation-link-vectors.json'),
    load('translation-template-v1.json'), load('translation-link-rule.mjs')
  ]);
  const { permitsTranslationLinks: linkRule } = await import('data:text/javascript;base64,' + rule.toString('base64'));
  return { golden: JSON.parse(golden), vectors: JSON.parse(vectors), template: JSON.parse(template), linkRule };
}

class TranslationTransport extends Observer {
  actor(name) {
    const actor = this.fixture.actors?.[name];
    need(actor && Number.isSafeInteger(actor.userId) && actor.userId > 0 &&
      /^B23_[A-Z0-9_]+$/.test(actor.tokenEnv), 'missing disposable translation actor');
    const token = process.env[actor.tokenEnv];
    need(token && !/[\r\n]/.test(token), 'missing disposable translation credential');
    return { ...actor, token };
  }

  async cancel(step, endpoint, requestId, inFlight) {
    const body = Buffer.from(JSON.stringify(step.body), 'utf8');
    const provider = endpoint.url.protocol === 'https:' ? https : http;
    let completed = false;
    let transportError = false;
    let responseStatus = null;
    let didAbort = false;
    const client = provider.request(endpoint.url, {
      method: 'POST', path: route, agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': body.length, Accept: 'application/json',
        Authorization: 'Bearer ' + this.actor(step.actor).token, 'X-Request-ID': requestId,
        'X-B12-Run': encodeURIComponent(this.req.run), 'X-B12-Case': this.req.case.id,
        'X-B12-Target': this.req.target, 'X-B12-Step': step.name }
    }, response => { completed = true; responseStatus = response.statusCode; response.resume(); });
    const closed = new Promise(resolve => client.once('close', resolve));
    client.on('error', () => { if (!didAbort) transportError = true; });
    const timeout = setTimeout(() => client.destroy(new Error('fixture deadline')), 12000);
    client.end(body);
    try {
      await inFlight();
      if (transportError) return null;
      if (completed) return { cancelled: false, status: responseStatus };
      didAbort = true;
      client.destroy();
      await closed;
      return { cancelled: true };
    } finally {
      clearTimeout(timeout);
      client.destroy();
    }
  }
}

function execute(command, input, env) {
  if (!Array.isArray(command) || !command.length || !command.every(item => typeof item === 'string') ||
      !isAbsolute(command[0])) return Promise.resolve(null);
  return new Promise(resolve => {
    const child = execFile(command[0], command.slice(1), {
      env, timeout: input.phase === 'arm' ? 160000 : 20000, maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8', windowsHide: true
    }, (error, stdout) => {
      if (error) return resolve(null);
      try { resolve(JSON.parse(stdout)); } catch { resolve(null); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
}

function inWindow(proof, request) {
  const a = Date.parse(proof.startedAt);
  const b = Date.parse(proof.finishedAt);
  return Date.parse(request.openedAt) <= a && a <= b && b <= Date.now();
}

function makeProbe(site, fixture, request) {
  const env = { ...process.env };
  for (const actor of Object.values(fixture?.actors ?? {})) {
    if (typeof actor?.tokenEnv === 'string') delete env[actor.tokenEnv];
  }
  return async (source, phase, payload) => {
    const binding = site.sourceBindings?.[source];
    if (!id(binding) || (phase === 'collect' && binding !== request.sourceBindings[source])) return null;
    const input = { protocol: 'b23-translation-probe/1', binding, source, phase,
      run: request.run, trial: request.trial, case: request.case, target: request.target,
      heads: request.heads, vectorSha256: request.vectorSha256, deploymentReceipts: request.deploymentReceipts,
      openedAt: request.openedAt, ...payload };
    const proof = await execute(site.translation.commands?.[source], input, env);
    if (!proof || proof.protocol !== input.protocol || proof.binding !== binding || proof.source !== source ||
        proof.phase !== phase || proof.run !== input.run || proof.trial !== input.trial ||
        proof.case !== input.case || proof.target !== input.target ||
        !id(proof.receipt) || !inWindow(proof, request)) return null;
    return proof;
  };
}

function deployment(site, pins, request) {
  return Object.fromEntries(Object.entries(request.heads).map(([stack, head]) => {
    const candidate = pins.candidates?.[stack];
    const proof = site.deployments?.[stack];
    need(stacks.has(stack) && pin(head) && pin(candidate?.tree) && candidate.head === head &&
      proof?.head === head && proof.tree === candidate.tree && proof.receipt === request.deploymentReceipts[stack],
      'deployment does not match candidate');
    return [stack, candidate.tree];
  }));
}

function indexedProof(source, proof, started) {
  if (proof?.complete !== true || !Array.isArray(proof.rows)) return null;
  const indexed = new Map();
  for (const row of proof.rows) {
    const key = source === 'artifact' ? row?.stack : row?.step;
    if (!id(key) || indexed.has(key)) return null;
    if (source !== 'artifact') {
      const phase = started.get(key);
      if (!phase || row.request !== phase.request || row.stack !== phase.stack ||
          row.head !== phase.head || row.tree !== phase.tree) return null;
    }
    indexed.set(key, row);
  }
  return { ...proof, rows: indexed };
}

function receipt(request, source, result, checks) {
  const values = {};
  for (const key of checks.filter(check => check.source === source).map(check => check.key)) {
    if (typeof result[key] === 'boolean') values[key] = result[key];
  }
  if (!Object.keys(values).length) return null;
  return { binding: request.sourceBindings[source], trial: request.trial, complete: true,
    receipt: 'translation-' + source + '-' + hash(result.receipt).slice(0, 32),
    startedAt: result.startedAt, finishedAt: result.finishedAt, values };
}

async function exercise(request, trees, site, fixtures, fixture, probe, steps) {
  const measurements = {};
  const started = new Map();
  const proofWindowStart = now();
  const httpRows = new Map();
  if (fixture) {
    const config = {
      ...site, run: request.run, cases: { [request.target]: { [request.case]: fixture } }
    };
    const sharedRequest = { ...request, case: { id: request.case }, trees, checkouts: process.env.B23_CANDIDATE_TREES };
    try {
      const transport = new TranslationTransport(sharedRequest, config, []);
      for (const step of steps) {
        const alias = fixture.backends?.[step.stack];
        const endpoint = transport.endpoint(alias);
        need(endpoint.backend === step.stack, 'incorrect fixture backend');
        await transport.owner(step.actor, endpoint);
        const base = { step: step.name, request: randomUUID(), stack: endpoint.backend, actor: step.actor,
          head: endpoint.head, tree: endpoint.tree };
        const arm = await probe('control', 'arm', { ...base, action: step.action, input: step.body,
          modelText: step.modelText, cacheHex: step.cacheHex, cacheValue: step.cacheValue });
        if (arm?.ready !== true || arm.request !== base.request || arm.step !== base.step) break;
        const phase = { ...base, startedAt: now() };
        started.set(step.name, phase);
        try {
          const result = step.status === null
            ? await transport.cancel(step, endpoint, base.request, async () => {
              const barrier = await probe('control', 'model-accepted', base);
              need(barrier?.ready === true && barrier.request === base.request && barrier.step === base.step,
                'model acceptance barrier unavailable');
            })
            : await transport.http('POST', route, step.actor, step.body, endpoint, { id: base.request, step: step.name });
          if (result) httpRows.set(step.name, result);
        } catch {
          // The remaining trial still supplies whatever independent observations exist.
        }
        phase.finishedAt = now();
        const closed = await probe('control', 'close', { ...base, cancelled: httpRows.get(step.name)?.cancelled === true });
        if (closed?.ready !== true || closed.request !== base.request || closed.step !== base.step) break;
      }
    } catch { /* A missing fixture cannot stand in for a product result. */ }
  }
  const stop = now();
  if (httpRows.size) measurements.http = { rows: httpRows, startedAt: proofWindowStart, finishedAt: stop,
    receipt: 'translation-http-' + hash(JSON.stringify([...started.values()])).slice(0, 32) };
  const supplied = proofSources.filter(source => request.sourceBindings[source]);
  for (const [source, proof] of await Promise.all(supplied.map(async source => [
    source, await probe(source, 'collect', {
      requests: [...started.values()], trees,
      ...(source === 'artifact' ? { publicVectors: request.case === cacheCase ? 'cache-v1' : 'literal-links' } : {})
    })
  ]))) {
    const verified = indexedProof(source, proof, started);
    if (!verified) continue;
    if (source === 'artifact' && [...verified.rows].some(([stack, row]) =>
      row.head !== request.heads[stack] || row.tree !== trees[stack])) continue;
    measurements[source] = verified;
  }
  return measurements;
}

async function observe(request) {
  need(request.protocol === 'b23-observation/1' && request.group === 'translation' && cases.has(request.case) &&
    Array.isArray(request.measurements) && request.measurements.length > 0 &&
    id(request.run) && id(request.trial) && id(request.siteBinding), 'unexpected batch binding');
  const target = request.target.split('->');
  need(target.length === (request.case === cacheCase ? 2 : 1) && new Set(target).size === target.length &&
    target.every(stack => stacks.has(stack)), 'unexpected trial axis');
  const [site, pins] = await Promise.all([process.env.B23_SITE_FILE, process.env.B23_CANDIDATES_FILE].map(async path =>
    JSON.parse(await readFile(path, 'utf8'))));
  need(site.isolated === true && site.binding === request.siteBinding && (site.run === undefined || site.run === request.run) &&
    request.authority === pins.authority?.head && site.translation, 'isolated fixture or authority unavailable');
  const trees = deployment(site, pins, request);
  const fixtures = await authorityFiles(pins.authority);
  const fixture = site.translation.cases?.[request.target]?.[request.case];
  const probe = makeProbe(site, fixture, request);
  const steps = makePlan(request, fixtures.vectors, fixtures.golden);
  const observed = await exercise(request, trees, site, fixtures, fixture, probe, steps);
  const evaluated = evaluate(request, steps, observed, fixtures);
  const evidence = {};
  const used = new Set();
  for (const [source, values] of Object.entries(evaluated)) {
    const base = observed[source];
    if (!base || !request.sourceBindings[source] || used.has(base.receipt)) continue;
    const proof = receipt(request, source, { ...base, ...values }, request.measurements);
    if (proof) {
      evidence[source] = proof;
      used.add(base.receipt);
    }
  }
  const complete = request.measurements.every(({ source, key }) => Object.hasOwn(evidence[source]?.values ?? {}, key));
  return { binding: request, status: complete ? 'observed' : 'blocked', evidence };
}

let request = {};
try {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total > 65536) throw new Error('oversized observation binding');
    chunks.push(chunk);
  }
  request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  process.stdout.write(JSON.stringify(await observe(request)) + '\n');
} catch {
  process.stdout.write(JSON.stringify({ binding: request, status: 'blocked', evidence: {} }) + '\n');
}
