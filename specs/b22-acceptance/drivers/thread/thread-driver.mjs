import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { setTimeout as wait } from 'node:timers/promises';
import { Blocked, Failed, need, Observer } from '../shared/backend-io.mjs';
import { cases, CREATE, ROOT, FORWARD } from './thread-cases.mjs';

const authority = '3df83021ef446d8ed6ca786ef0fa5c239cc4d3b2';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sha = /^[a-f0-9]{40}$/;
const digest = /^[a-f0-9]{64}$/;
const token = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/;
const stacks = new Set(['nuxt', 'go', 'rust']);
const now = () => new Date().toISOString();
const isToken = value => typeof value === 'string' && token.test(value);
const isUuid = value => typeof value === 'string' && uuid.test(value);
const read = file => JSON.parse(readFileSync(file, 'utf8'));

function validate(req, site, manifest) {
  need(req?.protocol === 'b22-observation/1' && req.group === 'thread' && cases.has(req.case) &&
    req.authority === authority && isUuid(req.run) && isUuid(req.trial) &&
    digest.test(req.vectorSha256) && Number.isFinite(Date.parse(req.openedAt)), 'unsupported B2.2 thread request');
  const pair = typeof req.target === 'string' ? req.target.split('->') : [];
  need(pair.length >= 1 && pair.length <= 2 && pair.every(stack => stacks.has(stack)) &&
    (pair.length === 1 || req.case === ROOT), 'unsupported thread producer/consumer direction');
  const involved = [...new Set(pair)].sort();
  need(site?.isolated === true && isToken(req.siteBinding) && site.binding === req.siteBinding &&
    same(Object.keys(req.heads ?? {}).sort(), involved) &&
    same(Object.keys(req.deploymentReceipts ?? {}).sort(), involved),
  'isolated deployment not bound to batch');
  need(Array.isArray(req.measurements) && req.measurements.length > 0 &&
    req.measurements.every(m => isToken(m.source) && isToken(m.key)), 'measurement keys invalid');
  const sources = [...new Set(req.measurements.map(m => m.source))].filter(source => req.sourceBindings?.[source] !== undefined);
  need(sources.every(source => isToken(req.sourceBindings[source]) &&
    req.sourceBindings[source] === site.sourceBindings?.[source]), 'measurement source binding mismatches site');
  need(new Set(sources.map(source => req.sourceBindings[source])).size === sources.length,
    'measurement sources must be independent');
  for (const stack of involved) {
    need(sha.test(req.heads[stack]) && sha.test(manifest?.candidates?.[stack]?.tree) &&
      manifest.candidates[stack].head === req.heads[stack] && isToken(req.deploymentReceipts[stack]),
    'candidate head/tree not pinned');
  }
  return pair;
}

class Trial {
  constructor(request, site, manifest) {
    this.request = request;
    this.stacks = validate(request, site, manifest);
    const config = site.thread;
    this.fixture = config?.fixtures?.[request.case]?.[request.target];
    need(isToken(this.fixture?.lease) && this.fixture.disposableWrites === true &&
      typeof config.receiptDir === 'string' && isAbsolute(config.receiptDir),
    'dedicated fixture lease and private receipt directory required');
    this.receiptDir = config.receiptDir;
    this.witnessDir = config.witnessDir;
    this.deployments = config.deployments;
    this.measurements = request.measurements;
    this.log = [];
    this.detail = {};
    this.values = {};
    this.missing = [];
    this.startedAt = now();
    const trees = Object.fromEntries(this.stacks.map(stack => [stack, manifest.candidates[stack].tree]));
    this.io = new Observer({...request, trees, case:{id:request.case}},
      {run:request.run, isolated:true, sites:this.deployments,
        cases:{[request.target]:{[request.case]:{site:this.fixture.enabled, actors:this.fixture.actors}}}}, this.log);
    this.endpoint(this.fixture.enabled);
  }

  claim() {
    // A second invocation cannot repeat writes on the same disposable fixture.
    writeFileSync(join(this.receiptDir, this.request.run + '.' + this.fixture.lease + '.claim'), this.request.trial,
      {flag:'wx', mode:0o600});
  }

  endpoint(alias) {
    const site = this.io.endpoint(alias);
    need(isToken(site.alias) && site.receipt === this.request.deploymentReceipts[site.backend],
      'endpoint not tied to deployment receipt');
    return site;
  }

  need = need;

  requestId = randomUUID;

  async http(method, path, actor, site, step, body) {
    await this.io.owner(actor, site);
    return this.io.http(method, path, actor, body, site,
      {id:this.requestId(), step:'b22-' + this.request.trial + '-' + step});
  }

  fact(source, key, value) {
    if (this.measurements.some(m => m.source === source && m.key === key)) {
      (this.values[source] ??= {})[key] = value;
    }
  }

  noteError(error, stage) {
    if (error instanceof Failed || error?.constructor?.name === 'CursorMismatch') {
      if (this.request.case === ROOT) this.fact('http', 'rootRepliesCountAndContinuation', false);
      else this.missing.push(stage + ': unexpected observation');
    } else {
      this.missing.push(stage + ': observation incomplete');
    }
  }

  async witness(source) {
    if (typeof this.witnessDir !== 'string' || !isAbsolute(this.witnessDir)) return null;
    const file = join(this.witnessDir, this.request.trial + '.' + source + '.json');
    let value;
    for (let n = 0; n < 10; n++) {
      try { value = read(file); break; }
      catch { await wait(150); }
    }
    const end = Date.parse(value?.finishedAt);
    const start = Date.parse(value?.startedAt);
    if (!same(value?.request, this.request) || value.binding !== this.request.sourceBindings[source] ||
        value.trial !== this.request.trial || value.complete !== true || !isToken(value.receipt) ||
        !isToken(value.observer) || !(Date.parse(this.request.openedAt) <= start && start <= end && end <= Date.now()) ||
        !Array.isArray(value.requestIds) || !value.requestIds.length || !value.requestIds.every(isUuid)) return null;
    const actualIds = new Set(this.log.filter(row => row.step).map(row => row.request));
    for (const mode of ['local','redis']) {
      for (const socket of this.detail[mode]?.sockets ?? []) actualIds.add(socket.request);
    }
    return value.requestIds.every(requestId => actualIds.has(requestId)) ? value : null;
  }

  async evidence() {
    const evidence = {};
    for (const source of new Set(this.measurements.map(m => m.source))) {
      if (!isToken(this.request.sourceBindings?.[source])) continue;
      const values = this.values[source] ?? {};
      if (source === 'http') {
        if (Object.keys(values).length) evidence.http = this.localReceipt(source, values);
        continue;
      }
      const witness = await this.witness(source);
      if (source.startsWith('ws-')) {
        const mode = source.slice(3);
        const captured = this.detail[mode];
        const traced = witness?.delivery;
        if (verifiedDelivery(witness, captured, mode)) {
          captured.witnessedSource = {mode, sender:traced.senderInstance, receiver:traced.receiverInstance};
          if (mode === 'redis') captured.witnessedSource.brokerReceipt = traced.brokerReceipt;
          if (this.request.case === FORWARD && captured.refused) {
            values.forwardEvents = Math.max(...captured.hits);
          }
          if (this.request.case === CREATE && (!captured.bothReceived || !captured.normalWriteAndRead)) {
            values.threadDeliveryMatrix = false;
          } else if (this.request.case === CREATE && traced.threadMatrixComplete === true &&
                     typeof witness.values?.threadDeliveryMatrix === 'boolean') {
            values.threadDeliveryMatrix = witness.values.threadDeliveryMatrix;
          }
          if (Object.keys(values).length) evidence[source] = this.localReceipt(source, values, witness);
        }
        continue;
      }
      if (!witness) continue;
      for (const check of this.measurements.filter(m => m.source === source)) {
        const value = witness.values?.[check.key];
        if (typeof value === 'boolean' || Number.isSafeInteger(value)) values[check.key] = value;
      }
      if (Object.keys(values).length) evidence[source] = this.localReceipt(source, values, witness);
    }
    return evidence;
  }

  localReceipt(source, values, witness) {
    return {binding:this.request.sourceBindings[source], trial:this.request.trial,
      complete:true, receipt:witness?.receipt ?? this.request.trial,
      startedAt:witness?.startedAt ?? this.startedAt, finishedAt:witness?.finishedAt ?? now(), values};
  }
}

function verifiedDelivery(witness, captured, mode) {
  const delivery = witness?.delivery;
  return captured && delivery?.source === mode && delivery.drained === true &&
    same(delivery.connectionRequests, captured.sockets.map(socket => socket.request)) &&
    delivery.connectionRequests.every(request => witness.requestIds.includes(request)) &&
    captured.actionRequests.length > 0 && captured.actionRequests.every(request => witness.requestIds.includes(request)) &&
    isToken(delivery.senderInstance) && isToken(delivery.receiverInstance) &&
    (mode === 'local' ? delivery.redisDisabled === true && delivery.senderInstance === delivery.receiverInstance :
      delivery.redisObserved === true && isToken(delivery.brokerReceipt) && delivery.senderInstance !== delivery.receiverInstance);
}

let request = null;
let evidence = {};
let status = 'blocked';
try {
  request = JSON.parse(readFileSync(0, 'utf8'));
  const sitePath = process.env.B22_SITE_FILE;
  const manifestPath = process.env.B22_CANDIDATES_FILE;
  need(typeof sitePath === 'string' && typeof manifestPath === 'string', 'private fixture and candidate manifests missing');
  const ctx = new Trial(request, read(sitePath), read(manifestPath));
  ctx.claim();
  try { await cases.get(request.case)(ctx); }
  catch (error) { ctx.noteError(error, 'thread-path'); }
  const privateReceipt = {
    protocol:request.protocol, run:request.run, trial:request.trial, case:request.case, target:request.target,
    http:ctx.log, observations:ctx.detail, missing:ctx.missing
  };
  writeFileSync(join(ctx.receiptDir, request.trial + '.requests.json'), JSON.stringify(privateReceipt),
    {flag:'wx', mode:0o600});
  evidence = await ctx.evidence();
  writeFileSync(join(ctx.receiptDir, request.trial + '.json'), JSON.stringify(privateReceipt),
    {flag:'wx', mode:0o600});
  if (Object.keys(evidence).length) status = 'observed';
} catch {
  evidence = {};
}
process.stdout.write(JSON.stringify({binding:request, status, evidence}) + '\n');
