import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual as same, promisify } from 'node:util';
import { Observer, Blocked, need } from '../../../b22-acceptance/drivers/shared/backend-io.mjs';
import { businessCode, cases, qualifiedWitnessValue, witnessSteps } from './knowledge-cases.mjs';
import { headerRequest } from './header-http.mjs';

const stacks = new Set(['nuxt', 'go', 'rust']);
const token = /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/;
const safeLabel = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const hex = /^[a-f0-9]{64}$/;
const now = () => new Date().toISOString();
const usable = x => typeof x === 'string' && token.test(x);
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const exec = promisify(execFile);

class Invariant extends Error {}

class Trial {
  constructor(request, site, pins) {
    this.request = request;
    this.config = site.knowledgeDocs;
    this.roles = request.target?.split('->') ?? [];
    const definition = cases.get(request.case);
    need(request.protocol === 'b23-observation/1' && request.group === 'knowledge-docs' && definition &&
      request.authority === pins.authority.head && request.migration === pins.migration.head &&
      uuid.test(request.run) && uuid.test(request.trial) && hex.test(request.vectorSha256) &&
      Number.isFinite(Date.parse(request.openedAt)) && this.roles.every(x => stacks.has(x)) &&
      this.roles.length === definition.arity && new Set(this.roles).size === this.roles.length,
    'unsupported knowledge-docs trial');
    need(site.isolated === true && usable(site.binding) && request.siteBinding === site.binding &&
      Array.isArray(request.measurements) && request.measurements.length &&
      request.measurements.every(m => usable(m.source) && usable(m.key) &&
        usable(request.sourceBindings?.[m.source]) && site.sourceBindings?.[m.source] === request.sourceBindings[m.source]),
    'site or source binding mismatch');
    const trees = {};
    for (const stack of this.roles) {
      const expected = pins.candidates[stack];
      const deployed = site.deployments?.[stack];
      need(expected && expected.head === request.heads?.[stack] && deployed?.head === expected.head &&
        deployed.tree === expected.tree && /^[a-f0-9]{40}$/.test(expected.tree) &&
        usable(deployed.receipt) && deployed.receipt === request.deploymentReceipts?.[stack],
      'candidate artifact or deployment receipt mismatch');
      trees[stack] = expected.tree;
    }
    this.fixture = this.config?.fixtures?.[request.case]?.[request.target];
    need(this.fixture?.disposable === true && typeof this.fixture.lease === 'string' && safeLabel.test(this.fixture.lease) &&
      typeof this.config.receiptDir === 'string' && isAbsolute(this.config.receiptDir), 'isolated fixture unavailable');
    this.log = [];
    this.audit = [];
    this.details = {};
    this.values = {};
    this.startedAt = now();
    const casesConfig = {[request.target]:{[request.case]:{site:this.fixture.producer, actors:this.fixture.actors}}};
    this.io = new Observer({...request, trees, case:{id:request.case}},
      {run:request.run, isolated:true, sites:this.config.endpoints, cases:casesConfig}, this.log);
    this.producer = this.endpoint(this.fixture.producer, this.roles[0]);
    this.consumer = this.roles.length === 2 ? this.endpoint(this.fixture.consumer, this.roles[1]) : this.producer;
    this.controllerStarted = false;
  }

  endpoint(alias, stack) {
    const endpoint = this.io.endpoint(alias);
    need(usable(alias) && endpoint.backend === stack && endpoint.receipt === this.request.deploymentReceipts[stack] &&
      usable(endpoint.instanceReceipt), 'endpoint has no fixed deployment member proof');
    return endpoint;
  }

  claim() {
    writeFileSync(join(this.config.receiptDir, this.request.run + '.' + this.fixture.lease + '.claim'),
      this.request.trial, {flag:'wx', mode:0o600});
  }

  async http(step, method, path, actor, body, endpoint = this.producer,
    {requestId = randomUUID(), documents = false, preflight} = {}) {
    need(safeLabel.test(step) && path.startsWith('/api/v2/') && !/[\r\n]/.test(path), 'invalid operation label or path');
    if (actor !== null) await this.io.owner(actor, endpoint);
    const trace = 'b23-' + this.request.trial + '-' + step;
    const generates = method === 'POST' && path.endsWith('/knowledge-generate');
    let result, startedAt, finishedAt;
    if (documents || preflight || generates) {
      const headers = {Accept:'application/json','X-Request-ID':requestId,
        'X-B12-Run':this.request.run,'X-B12-Case':this.request.case,'X-B12-Target':this.request.target,
        'X-B12-Step':trace,'X-B23-Trial':this.request.trial};
      if (documents) headers['X-Neko-Knowledge-Capability'] = 'group-knowledge-doc-v1';
      if (preflight) {
        need(method === 'OPTIONS' && actor === null && !documents && body === undefined,'invalid preflight operation');
        headers.Origin = preflight.origin;
        headers['Access-Control-Request-Method'] = preflight.method;
        headers['Access-Control-Request-Headers'] = preflight.headers;
      }
      if (actor !== null) headers.Authorization = 'Bearer ' + this.io.actor(actor).token;
      result = await headerRequest({endpoint,method,path,payload:body,headers,id:requestId,
        timeout:generates ? 60000 : 7000});
      ({startedAt,finishedAt} = result);
    } else {
      result = await this.io.http(method,path,actor,body,endpoint,{id:requestId,step:trace});
      const {start,end} = this.log[result.phase];
      startedAt = new Date(start).toISOString();
      finishedAt = new Date(end).toISOString();
    }
    this.audit.push({step, requestId:result.id, instanceReceipt:endpoint.instanceReceipt,
      status:result.status, code:businessCode(result), startedAt, finishedAt});
    return result;
  }

  record(key, value) {
    this.values[key] = value;
  }

  need = need;

  assert(condition, label) {
    if (!condition) {
      this.details.mismatch = label;
      throw new Invariant(label);
    }
  }

  async control(phase, input = {}) {
    const config = this.config.controller;
    need(isAbsolute(config?.executable ?? '') && hex.test(config?.sha256 ?? '') &&
      createHash('sha256').update(readFileSync(config.executable)).digest('hex') === config.sha256,
    'fixed isolated control adapter unavailable');
    const binding = this.request;
    const issuedAt = now();
    if (phase !== 'release') this.controllerStarted = true;
    let value;
    try {
      // execFile has no stdin input option. The controller receives structured
      // stdin through the child stream, without passing fixture fields in argv.
      const fixtureCredentials = new Set(Object.values(this.fixture.actors ?? {})
        .map(actor => actor?.tokenEnv).filter(name => typeof name === 'string').map(name => name.toUpperCase()));
      const env = Object.fromEntries(Object.entries(process.env)
        .filter(([key]) => !fixtureCredentials.has(key.toUpperCase())));
      const child = exec(config.executable, [], {env, encoding:'utf8', timeout:30000, maxBuffer:65536, windowsHide:true});
      child.child.stdin.on('error', () => {});
      child.child.stdin.end(JSON.stringify({binding, phase, issuedAt, lease:this.fixture.lease, input,
        requests:this.audit}));
      value = JSON.parse((await child).stdout);
    } catch {
      throw new Blocked('isolated control adapter did not confirm phase');
    }
    need(same(value?.binding, binding) && value.phase === phase && value.lease === this.fixture.lease &&
      value.status === 'ready' && usable(value.receipt) && Date.parse(value.observedAt) >= Date.parse(issuedAt) &&
      Date.parse(value.observedAt) <= Date.now(), 'independent phase confirmation unavailable');
    this.details[phase] = value.receipt;
    return value;
  }

  async evidence() {
    const evidence = {};
    const sources = new Set(this.request.measurements.map(row => row.source));
    const actualRequests = new Set(this.audit.map(row => row.requestId));
    const proofs = await Promise.all([...sources].filter(source => source !== 'http').map(async source => {
      return [source, await this.witness(source, actualRequests)];
    }));
    const http = this.select('http', this.values);
    if (Object.keys(http).length) evidence.http = {
      binding:this.request.sourceBindings.http, trial:this.request.trial, complete:true,
      receipt:'http-' + this.request.trial, startedAt:this.startedAt, finishedAt:now(), values:http
    };
    const usedReceipts = new Set(evidence.http ? [evidence.http.receipt] : []);
    for (const [source, proof] of proofs) {
      if (!proof || usedReceipts.has(proof.receipt)) continue;
      const values = this.select(source, proof.values);
      if (!Object.keys(values).length) continue;
      const {binding, trial, complete, receipt, startedAt, finishedAt} = proof;
      evidence[source] = {binding, trial, complete, receipt, startedAt, finishedAt, values};
      usedReceipts.add(receipt);
    }
    return evidence;
  }

  select(source, values) {
    return Object.fromEntries(this.request.measurements.filter(row => row.source === source && (
      typeof values?.[row.key] === 'boolean' || Number.isSafeInteger(values?.[row.key])
    )).map(row => [row.key, values[row.key]]));
  }

  async witness(source, actualRequests) {
    const directory = this.config.witnessDir;
    if (!isAbsolute(directory ?? '') || !actualRequests.size) return null;
    let proof;
    for (let i = 0; i < 12; i++) {
      try { proof = read(join(directory, this.request.trial + '.' + source + '.json')); break; }
      catch { await sleep(150); }
    }
    if (!same(proof?.request, this.request) || proof.binding !== this.request.sourceBindings[source] ||
        proof.trial !== this.request.trial || proof.complete !== true || !usable(proof.receipt) ||
        !usable(proof.observer) || !Array.isArray(proof.requestIds) || !proof.requestIds.length ||
        !proof.requestIds.every(id => actualRequests.has(id))) return null;
    const start = Date.parse(proof.startedAt);
    const end = Date.parse(proof.finishedAt);
    if (!(Date.parse(this.request.openedAt) <= start && start <= end && end <= Date.now())) return null;
    // Each source cites the requests covering the value it produced.
    const values = {};
    for (const [key, value] of Object.entries(this.select(source, proof.values))) {
      const linked = proof.valueRequests?.[key];
      const families = witnessSteps[key] ?? [];
      const covered = Array.isArray(linked) && families.length > 0 && families.every(family => {
        const hits = this.audit.filter(entry => family.endsWith('-') ? entry.step.startsWith(family) : entry.step === family);
        return hits.length > 0 && hits.every(entry => linked.includes(entry.requestId) &&
          (!proof.facts?.[key] || (start <= Date.parse(entry.startedAt) && Date.parse(entry.finishedAt) <= end)));
      });
      if (covered && linked.every(id => proof.requestIds.includes(id))) {
        const qualified = qualifiedWitnessValue(key, value, proof.facts?.[key], this.details, this.audit);
        if (qualified !== undefined) values[key] = qualified;
      }
    }
    return {...proof, values};
  }
}

let request;
let evidence = {};
try {
  request = JSON.parse(readFileSync(0, 'utf8'));
  const trial = new Trial(request, read(process.env.B23_SITE_FILE), read(process.env.B23_CANDIDATES_FILE));
  trial.claim();
  const def = cases.get(request.case);
  try {
    for (const operation of [def, def.additional]) {
      if (!operation || (operation === def.additional &&
          !request.measurements.some(row => row.source === 'http' && row.key === operation.httpKey))) continue;
      try {
        await operation.run(trial);
      } catch (error) {
        if (error instanceof Invariant) trial.record(operation.httpKey, false);
        else trial.details.incomplete = true;
      }
    }
  } finally {
    if (trial.controllerStarted) {
      try { await trial.control('release'); }
      catch { trial.details.controlReleaseUnconfirmed = true; }
    }
  }
  writeFileSync(join(trial.config.receiptDir, 'http-' + request.trial + '.json'), JSON.stringify({
    protocol:request.protocol, run:request.run, trial:request.trial, target:request.target, case:request.case,
    requests:trial.audit, details:trial.details
  }), {flag:'wx', mode:0o600});
  evidence = await trial.evidence();
} catch {
  // The runner treats missing bound evidence as blocked. Credentials and
  // third-party diagnostics stay on the isolated server.
}
process.stdout.write(JSON.stringify({binding:request ?? null,
  status:Object.keys(evidence).length ? 'observed' : 'blocked', evidence}) + '\n');
