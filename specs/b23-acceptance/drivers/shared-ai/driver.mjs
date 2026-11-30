import http from 'node:http';
import https from 'node:https';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual, promisify } from 'node:util';
import { Observer, need } from '../../../b22-acceptance/drivers/shared/backend-io.mjs';
import { cases } from './measurements.mjs';

const exec = promisify(execFile);
const parse = async path => JSON.parse(await readFile(path, 'utf8'));
const token = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const label = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const git = /^[0-9a-f]{40}$/;
const sha = /^[0-9a-f]{64}$/;
const now = () => new Date().toISOString();
const code = response => response?.json?.data?.code ?? response?.json?.code;
const endpoints = {
  translation: { path: () => '/api/v2/ai/translate', template: '/api/v2/ai/translate' },
  summary: { path: id => `/api/v2/ai/posts/${id}/summarize`, template: '/api/v2/ai/posts/{id}/summarize' },
  digest: { path: id => `/api/v2/ai/chat/channels/${id}/digest`, template: '/api/v2/ai/chat/channels/{id}/digest' },
  legacy: { path: id => `/api/v2/ai/conversations/${id}/generate`, template: '/api/v2/ai/conversations/{id}/generate' },
  knowledge: { path: id => `/api/v2/ai/conversations/${id}/knowledge-generate`, template: '/api/v2/ai/conversations/{id}/knowledge-generate' },
};

function hasRateHeaders(response, rejected) {
  return ['ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset'].every(k => /^\d+$/.test(response?.headers?.[k] ?? '')) &&
    (rejected ? /^[1-9]\d*$/.test(response.headers['retry-after'] ?? '') : response.headers['retry-after'] === undefined);
}

function evaluateHTTP(caseID, observations, plan) {
  const pick = steps => steps.map(step => observations.find(record => record.step === step));
  const values = {};
  if (caseID === 'ai-provider-authority') {
    const found = pick(['revoke-before', 'revoke-after']);
    if (found.every(r => r?.response && r.phaseProved)) {
      values.afterRevocationNoReleasedResult = found.every(r => r.response.status === 503 && code(r.response) === 50301 &&
        (r.response.json?.error === true ? r.response.json?.data?.data === null : r.response.json?.data === null));
    }
  } else if (caseID === 'ai-quota-atomic-parity') {
    const successes = pick(['summary-json', 'summary-sse', 'digest', 'translate-miss', 'summary-empty', 'translate-hit']);
    const rejected = pick(['outer-reject', 'inner-reject']);
    if ([...successes, ...rejected].every(r => r?.response) && rejected.every(r => r.phaseProved)) {
      values['42901ActualLayerAndSuccessAdmissionHeaders'] =
        successes.every(r => r.response.status === 200 && hasRateHeaders(r.response, false) &&
          (r.step === 'summary-sse' ? r.response.events?.join(',') === 'done' : code(r.response) === 200)) &&
        rejected.every(r => r.response.status === 429 && code(r.response) === 42901 && hasRateHeaders(r.response, true) &&
          r.response.headers['retry-after'] === String(r.control?.rejectingRetryAfter) &&
          ['limit', 'remaining', 'reset'].every(k => r.response.headers['ratelimit-' + k] === String(r.control?.outerAdmission?.[k])));
    }
  } else if (caseID === 'ai-audit-cancel-error') {
    const found = pick(['provider-error', 'configuration-mismatch']);
    if (found.every(r => r?.response && r.phaseProved)) {
      values.nestedErrorUrlIsSanitizedRouteTemplate = found.every(record => [
        record.response.json?.url, record.response.json?.data?.url,
      ].filter(url => url !== undefined).length > 0 && [
        record.response.json?.url, record.response.json?.data?.url,
      ].filter(url => url !== undefined).every(url => url === record.template));
    }
  } else {
    const found = pick(cases[caseID].steps);
    if (found.every(r => r?.response && r.phaseProved) && typeof plan.steps?.success?.expectedTranslation === 'string') {
      const [success, throttle, malformed, oversized, cancel] = found;
      values.nativeSuccessThrottleMalformedOversizeAndCancellation =
        success.response.status === 200 && code(success.response) === 200 &&
        success.response.json?.data?.text === plan.steps.success.expectedTranslation &&
        [throttle, malformed, oversized].every(r => r.response.status === 503 && code(r.response) === 50301) &&
        cancel.response.aborted === true;
    }
  }
  return values;
}

// Observer.http handles normal JSON. The same checked endpoint and credentials
// are used for timed streaming/abort operations, with no redirect or proxy.
async function instrument(io, request, signal) {
  const { site, step, path, actor, id, body, stream } = request;
  const wire = site.url.protocol === 'https:' ? https : http;
  const payload = Buffer.from(JSON.stringify(body));
  const headers = {
    Accept: stream ? 'text/event-stream' : 'application/json',
    Authorization: `Bearer ${io.actor(actor).token}`,
    'Content-Type': 'application/json',
    'Content-Length': payload.length,
    'X-Request-ID': id,
    'X-B12-Run': io.req.run,
    'X-B12-Case': io.req.case.id,
    'X-B12-Step': step,
    'X-B12-Target': io.req.target,
  };
  return new Promise((resolve, reject) => {
    let responseFinished = false;
    const req = wire.request(site.url, { path, method:'POST', headers, agent:false, signal }, res => {
      const chunks = [];
      let length = 0;
      res.on('data', chunk => {
        length += chunk.length;
        if (length > 1048576) req.destroy(new Error('response limit'));
        else chunks.push(chunk);
      });
      res.on('error', () => signal?.aborted && !responseFinished ? resolve({ aborted:true }) : reject(new Error('incomplete response')));
      res.on('end', () => {
        responseFinished = true;
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try { json = JSON.parse(text); } catch {}
        const events = [];
        for (const frame of text.split(/\r?\n\r?\n/)) {
          if (!frame || !frame.split(/\r?\n/).some(line => !line.startsWith(':'))) continue;
          events.push(frame.match(/^event:[ \t]*([^\r\n]+)$/m)?.[1] ?? 'message');
        }
        resolve({ status:res.statusCode, headers:res.headers, json, events, aborted:false });
      });
    });
    const timer = setTimeout(() => req.destroy(new Error('observation deadline')), 15000);
    req.on('close', () => clearTimeout(timer));
    req.on('error', () => signal?.aborted && !responseFinished ? resolve({ aborted:true }) : reject(new Error('HTTP unavailable')));
    req.end(payload);
  });
}

async function controller(config, binding, lease, phase, operation) {
  const command = config.controller;
  need(isAbsolute(command?.executable ?? '') && sha.test(command?.sha256 ?? '') &&
    createHash('sha256').update(await readFile(command.executable)).digest('hex') === command.sha256, 'isolated controller unavailable');
  const proc = exec(command.executable, [], { encoding:'utf8', timeout:20000, maxBuffer:65536, windowsHide:true });
  proc.child.stdin.on('error', () => {});
  proc.child.stdin.end(JSON.stringify({ binding, lease, phase, operation }));
  const { stdout } = await proc;
  const result = JSON.parse(stdout);
  need(result.phase === phase && result.run === binding.run && result.trial === binding.trial && result.requestId === operation.requestId &&
    result.step === operation.step && result.lease === lease && result.ready === true, 'unbound control response');
  return result;
}

async function readWitness(dir, source, request, observations) {
  if (!isAbsolute(dir ?? '') || !label.test(source)) return;
  const path = join(dir, `${request.run}.${request.trial}.json`);
  const maxChecks = observations.length > 0 ? 15 : 1;
  for (let attempt = 0; attempt < maxChecks; attempt++) {
    try {
      const proof = await parse(path);
      const started = Date.parse(proof.startedAt), finished = Date.parse(proof.finishedAt);
      const complete = proof.source === source && proof.binding === request.sourceBindings[source] &&
        proof.siteBinding === request.siteBinding && proof.run === request.run && proof.trial === request.trial &&
        proof.case === request.case && proof.target === request.target && proof.complete === true &&
        proof.authority === request.authority && proof.migration === request.migration && proof.vectorSha256 === request.vectorSha256 &&
        isDeepStrictEqual(proof.heads, request.heads) && isDeepStrictEqual(proof.deploymentReceipts, request.deploymentReceipts) &&
        token.test(proof.receipt ?? '') && Date.parse(request.openedAt) <= started && started <= finished && finished <= Date.now();
      if (!complete) return;
      if (source === 'artifact') return proof;
      if (!Array.isArray(proof.facts) || proof.facts.length === 0) return;
      const actual = new Map(observations.filter(row => row.issued).map(row => [row.step, row.id]));
      if (proof.facts.some(row => actual.get(row.step) !== row.requestId || !uuid.test(row.requestId ?? ''))) return;
      return proof;
    } catch (error) {
      if (error?.code !== 'ENOENT') return;
    }
    if (attempt < maxChecks - 1) await delay(100);
  }
}

async function run(request) {
  const site = await parse(process.env.B23_SITE_FILE);
  const pins = await parse(process.env.B23_CANDIDATES_FILE);
  const config = site.sharedAI;
  const plan = config?.fixtures?.[request.case]?.[request.target];
  const spec = cases[request.case];
  const targets = request.target.split('->');
  const validTarget = targets.length === (request.case === 'ai-quota-atomic-parity' ? 2 : 1) &&
    new Set(targets).size === targets.length && targets.every(stack => ['go','rust','nuxt'].includes(stack));
  need(spec && validTarget && request.protocol === 'b23-observation/1' && request.group === 'shared-ai' &&
    uuid.test(request.run) && uuid.test(request.trial) && sha.test(request.vectorSha256) &&
    request.authority === pins.authority.head && request.migration === pins.migration.head &&
    site.isolated === true && site.binding === request.siteBinding && token.test(site.binding) &&
    request.measurements.every(m => label.test(m.source) && label.test(m.key) && token.test(request.sourceBindings[m.source]) &&
      request.sourceBindings[m.source] === site.sourceBindings?.[m.source]), 'unbound shared-AI trial');
  need(plan?.disposable === true && label.test(plan.lease ?? '') && isAbsolute(config.leaseDir ?? '') &&
    new Set(Object.values(config.witnessDirs ?? {})).size === Object.keys(config.witnessDirs ?? {}).length, 'disposable isolated fixture unavailable');
  const trees = {};
  for (const stack of targets) {
    const expected = pins.candidates[stack], deployed = site.deployments[stack];
    need(expected.head === request.heads[stack] && deployed.head === expected.head && deployed.tree === expected.tree &&
      git.test(expected.tree) && token.test(deployed.receipt) && deployed.receipt === request.deploymentReceipts[stack], 'candidate deployment mismatch');
    trees[stack] = expected.tree;
  }
  const io = new Observer({ ...request, trees, case:{ id:request.case } }, {
    run:request.run, isolated:true, sites:config.endpoints,
    cases:{ [request.target]:{ [request.case]:{ site:plan.producer, actors:plan.actors } } },
  }, []);
  const startedAt = now();
  await writeFile(join(config.leaseDir, `${request.run}.${plan.lease}.claim`), request.trial, { flag:'wx', mode:0o600 });
  const observations = [];
  const operation = async step => {
    const f = plan.steps?.[step];
    if (!f) return;
    const record = { step, id:randomUUID(), issued:false };
    observations.push(record);
    let control, pending, aborter;
    try {
      const consumer = step === 'concurrent-consumer' || f.consumer === true;
      const site = io.endpoint(consumer ? plan.consumer : plan.producer);
      const stack = targets[consumer ? 1 : 0];
      need(site.backend === stack && site.receipt === request.deploymentReceipts[stack] && token.test(site.instanceReceipt), 'instance proof mismatch');
      const route = endpoints[f.operation];
      need(route && typeof f.actor === 'string' && f.body && typeof f.body === 'object' && !Array.isArray(f.body), 'missing product operation fixture');
      need(f.operation === 'translation' || (['legacy','knowledge'].includes(f.operation) ? uuid.test(f.resource) : Number.isSafeInteger(f.resource) && f.resource > 0), 'invalid product resource');
      await io.owner(f.actor, site);
      const wireStep = `b23-${request.trial}-${step}`;
      const phase = { step, requestId:record.id, backend:stack, instanceReceipt:site.instanceReceipt, fixtureId:f.fixtureId ?? null };
      record.template = route.template;
      control = () => controller(config, request, plan.lease, 'release', phase);
      record.control = await controller(config, request, plan.lease, 'arm', phase);
      const cancel = step === 'cancel' || step === 'client-cancel';
      aborter = cancel ? new AbortController() : null;
      const path = route.path(f.resource);
      record.issued = true;
      if (aborter) {
        pending = instrument(io, { site, step:wireStep, path, actor:f.actor, id:record.id, body:f.body, stream:f.stream === true }, aborter.signal);
        pending.catch(() => {});
        await controller(config, request, plan.lease, 'await-inflight', phase);
        aborter.abort();
      } else if (f.stream === true) {
        pending = instrument(io, { site, step:wireStep, path, actor:f.actor, id:record.id, body:f.body, stream:true });
      } else {
        pending = io.http('POST', path, f.actor, f.body, site, { id:record.id, step:wireStep });
      }
      record.response = await pending;
      const receipt = await controller(config, request, plan.lease, 'settle', phase);
      record.control = receipt;
      record.phaseProved = true;
    } catch {
      aborter?.abort();
      await pending?.catch(() => {});
    } finally {
      try { await control?.(); } catch { record.phaseProved = false; }
    }
  };
  for (const step of spec.steps) {
    if (step === 'concurrent-producer') await Promise.all([operation(step), operation('concurrent-consumer')]);
    else if (step !== 'concurrent-consumer') await operation(step);
  }

  const evidence = {};
  const keys = Object.groupBy(request.measurements, row => row.source);
  const proofs = await Promise.all(Object.keys(keys).map(async source => [source, source === 'http' ? null : await readWitness(config.witnessDirs?.[source], source, request, observations)]));
  const used = new Set();
  for (const [source, proof] of proofs) {
    const values = {};
    const httpValues = source === 'http' ? evaluateHTTP(request.case, observations, plan) : null;
    if (source !== 'http' && (!proof || used.has(proof.receipt) || proofs.some(([other, p]) => other !== source && p?.receipt === proof.receipt))) continue;
    for (const { key } of keys[source]) {
      const value = source === 'http' ? httpValues[key] : spec.observe[source]?.[key]?.(proof.facts, plan);
      if (typeof value === 'boolean') values[key] = value;
    }
    if (!Object.keys(values).length) continue;
    const receipt = source === 'http' ? randomUUID() : proof.receipt;
    used.add(receipt);
    evidence[source] = {
      binding:request.sourceBindings[source], trial:request.trial, complete:true, receipt,
      startedAt:source === 'http' ? startedAt : proof.startedAt,
      finishedAt:source === 'http' ? now() : proof.finishedAt,
      values,
    };
  }
  const status = request.measurements.every(m => Object.hasOwn(evidence[m.source]?.values ?? {}, m.key)) ? 'observed' : 'blocked';
  return { binding:request, status, evidence };
}

let request;
try {
  const chunks = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 65536) throw new Error('request limit');
    chunks.push(chunk);
  }
  request = JSON.parse(Buffer.concat(chunks));
  process.stdout.write(JSON.stringify(await run(request)) + '\n');
} catch {
  process.stdout.write(JSON.stringify({ binding:request ?? null, status:'blocked', evidence:{} }) + '\n');
}
