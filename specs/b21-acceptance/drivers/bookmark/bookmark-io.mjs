import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { Observer, Blocked, Failed, need, positive } from './backend-io.mjs';

const token = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/.test(value);
const digest = raw => createHash('sha256').update(raw).digest('hex');
const measuredStrings = new Set(['attach', 'unbookmark', 'N_BOOKMARK_COLLECTION_ITEMS', 'N_POST_BOOKMARKS',
  'N_BOOKMARK_COLLECTIONS', 'N_USERS']);

function sanitize(value, depth = 0) {
  if (depth < 4 && Array.isArray(value) && value.length <= 128) {
    return value.map(x => sanitize(x, depth + 1));
  }
  if (value === null || typeof value === 'boolean' || Number.isSafeInteger(value) || measuredStrings.has(value)) return value;
  return '[unexpected measurement]';
}

async function trustedFile(path) {
  need(typeof path === 'string' && isAbsolute(path), 'private absolute file required');
  const info = await lstat(path);
  need(info.isFile() && !info.isSymbolicLink() && info.size <= 4 * 1024 * 1024 &&
    (process.platform === 'win32' || (info.mode & 0o022) === 0), 'invalid trusted file');
  return readFile(path);
}

function pipe(executable, request, timeout) {
  // Oracle/DBA credentials use their own protected environment. Do not pass
  // disposable HTTP bearer values to any of the independent witnesses.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('B12_')));
  return new Promise((resolve, reject) => {
    const child = execFile(executable, { timeout, maxBuffer: 256 * 1024, env, windowsHide: true }, (err, stdout) => {
      if (err) return reject(new Blocked('independent adapter failed or timed out'));
      try { resolve(JSON.parse(stdout)); } catch { reject(new Blocked('invalid independent adapter response')); }
    });
    child.stdin.on('error', () => reject(new Blocked('independent adapter did not accept the request')));
    child.stdin.end(JSON.stringify(request));
  });
}

export const codes = responses => responses.map(r => r.code);
export const collection = '/api/v2/users/me/bookmark-collections';
export const bookmarks = '/api/v2/users/me/bookmarks';
export const primary = post => `/api/v2/posts/${post}/bookmarks`;
export const member = (post, id) => `/api/v2/posts/${post}/bookmark-collections/${id}`;
export const query = (path, fields) => path + '?' + new URLSearchParams(fields);

export class BookmarkObservation {
  static async open(req) {
    const config = JSON.parse(await trustedFile(process.env.B21_SITE_FILE));
    const local = config.bookmark;
    const pinned = config.deployments?.[req.target];
    need(config.isolated === true && config.binding === req.siteBinding && local &&
      pinned?.receipt === req.deploymentReceipts?.[req.target] && pinned.head === req.heads?.[req.target] &&
      /^[0-9a-f]{40}$/.test(pinned.tree), 'isolated bookmark deployment pin missing');
    need(Object.entries(req.sourceBindings).every(([source, value]) => token(value) &&
      value === config.sourceBindings?.[source]) &&
      new Set(Object.values(req.sourceBindings)).size === Object.keys(req.sourceBindings).length,
    'independent source binding mismatch');
    const fixture = local.fixtures?.[req.target]?.[req.case];
    need(fixture?.isolated === true && token(fixture.receipt) && token(fixture.site) &&
      fixture.actors && fixture.ids, 'dedicated isolated bookmark fixture required');
    const site = local.sites?.[fixture.site];
    need(site?.receipt === pinned.receipt && site.schemaState === 'ready' && site.backend === req.target,
      'ready service receipt missing');
    const directory = local.auditDirectory;
    need(typeof directory === 'string' && isAbsolute(directory), 'private audit directory required');
    const stat = await lstat(directory);
    need(stat.isDirectory() && !stat.isSymbolicLink() &&
      (process.platform === 'win32' || (stat.mode & 0o077) === 0), 'audit directory must be private');
    const wire = new Observer({ ...req, case: { id: req.case }, trees: { [req.target]: pinned.tree } }, {
      run: req.run, isolated: true, sites: local.sites,
      cases: { [req.target]: { [req.case]: fixture } },
    }, []);
    // A fixture receipt may only drive one trial, including failure or timeout.
    // A reset must supply a new receipt, never retry an ambiguous write.
    await writeFile(join(directory, digest(`${req.target}\n${req.case}\n${fixture.receipt}`) + '.claim'),
      JSON.stringify({ run: req.run, trial: req.trial }), { mode: 0o600, flag: 'wx' });
    return new BookmarkObservation(req, local, fixture, pinned, wire, directory, config.sourceBindings);
  }

  constructor(req, config, fixture, pinned, wire, directory, sourceBindings) {
    Object.assign(this, { req, config, fixture, pinned, wire, directory, sourceBindings });
    this.start = new Date().toISOString();
    this.receipt = randomUUID();
    this.values = {};
    this.phases = [];
    this.samples = [];
    this.checkpoints = new Set();
    this.missing = [];
  }

  id(field) {
    const result = this.fixture.ids[field];
    need(positive(result), 'missing positive disposable fixture id: ' + field);
    return result;
  }

  endpoint(state) {
    if (state === 'ready') return this.wire.site;
    const alias = this.fixture.schemaSites?.[state];
    const site = this.config.sites?.[alias];
    need(token(alias) && site?.backend === this.req.target && site.schemaState === state &&
      site.parentReceipt === this.pinned.receipt && token(site.receipt) &&
      site.receipt !== this.pinned.receipt, 'missing isolated deployment for ' + state);
    return this.wire.endpoint(alias);
  }

  async identity(actor, site = this.wire.site) {
    await this.wire.owner(actor, site);
  }

  async call(step, method, path, actor = 'owner', { site = this.wire.site, body, id, preflight = true } = {}) {
    if (method !== 'GET') need(this.fixture.disposableWrites === true &&
      (actor !== null || method === 'POST' && path === collection && step === 'without-session'),
    'disposable writes not enabled');
    if (actor !== null && preflight) await this.identity(actor, site);
    const result = await this.wire.http(method, path, actor, body, site, { step, id });
    const j = result.json;
    const privateRoute = path.startsWith(collection) || path.includes('/bookmark-collections/') ||
      path.startsWith(bookmarks + '?') && new URLSearchParams(path.split('?')[1]).has('collection_id');
    const cache = String(result.headers['cache-control']).toLowerCase().split(',').map(x => x.trim());
    const validCache = !privateRoute || cache.includes('private') && cache.includes('no-store');
    const validSuccess = result.status === 200 && j?.code === 200 && typeof j.message === 'string' &&
      Object.hasOwn(j, 'data') && Object.hasOwn(j, 'meta') &&
      (!privateRoute || path.startsWith(bookmarks + '?') || j.meta === null);
    const validError = result.status >= 400 && result.status <= 599 && j?.error === true &&
      j.statusCode === result.status && ['url','message','statusMessage'].every(k => typeof j[k] === 'string' && j[k].length) &&
      j.data?.code === result.status * 100 + 1 && typeof j.data.message === 'string' &&
      j.data.data === null && j.data.meta === null &&
      (result.status !== 503 || !/ORA-\d+|DPI-\d+|SQLSTATE|stack trace/i.test(JSON.stringify(j)));
    const code = validCache && validSuccess ? 200 : validCache && validError ? j.data.code : null;
    this.phases.push({ step, id: result.id, actor, site: site.alias, code });
    return { code, headers: result.headers, data: validSuccess ? j.data : undefined, meta: validSuccess ? j.meta : undefined };
  }

  // A completed partial group stays in the audit even if another required
  // phase is unavailable. An invalid measured response is exposed as null.
  async measure(key, execute) {
    try { this.values[key] = await execute(); }
    catch (error) {
      if (error instanceof Failed) this.values[key] = null;
      else if (error instanceof Blocked) this.missing.push(key);
      else throw error;
    }
  }

  async adapter(source, operation, stage, details = {}) {
    const config = this.config.adapters?.[source];
    need(config && /^[0-9a-f]{64}$/.test(config.sha256), 'missing isolated adapter: ' + source);
    try {
      need(digest(await trustedFile(config.executable)) === config.sha256, 'isolated adapter hash mismatch');
    } catch { throw new Blocked('trusted independent adapter unavailable'); }
    const startedAt = this.start;
    const binding = { protocol: 'b21-bookmark-witness/1', run: this.req.run, trial: this.req.trial,
      target: this.req.target, case: this.req.case, head: this.req.heads[this.req.target], tree: this.pinned.tree,
      authority: this.req.authority, vectorSha256: this.req.vectorSha256, siteBinding: this.req.siteBinding,
      deploymentReceipt: this.pinned.receipt, fixtureReceipt: this.fixture.receipt, source,
      sourceBinding: config.binding, operation, stage, nonce: randomUUID() };
    need(token(config.binding) && config.binding === this.sourceBindings[source] &&
      !Object.entries(this.sourceBindings).some(([other, binding]) => other !== source && binding === config.binding),
    'adapter source binding mismatch');
    const r = await pipe(config.executable, { binding, startedAt, details, requests: this.phases },
      operation === 'collect' ? 12000 : 2000);
    need(r?.status === 'observed' && token(r.receipt) &&
      Object.keys(r.binding ?? {}).length === Object.keys(binding).length &&
      Object.entries(binding).every(([k,v]) => r.binding[k] === v), 'independent observation missing or unbound');
    return r;
  }

  async checkpoint(stage, details = {}) {
    try {
      await this.adapter('oracle', 'checkpoint', stage, details);
      this.checkpoints.add(stage);
    }
    catch (error) {
      if (!(error instanceof Blocked)) throw error;
      this.missing.push('oracle:' + stage);
    }
  }

  async gatedWrite(stage, first, second, post, collectionId, actor) {
    await this.identity(actor);
    need(this.fixture.disposableWrites === true && ['attach','unbookmark'].includes(first) &&
      (second === null || ['attach','unbookmark'].includes(second)), 'isolated transaction gate not allowed');
    const firstId = randomUUID(), secondId = second === null ? null : randomUUID();
    const fields = { firstId, secondId, first, second, post, collection: collectionId, actor };
    const gate = (operation, extra = {}) => this.adapter('control', operation, stage, { ...fields, ...extra });
    await gate('arm-after-dml');
    const launch = (operation, id, position) => this.call(stage + '-' + position,
      operation === 'attach' ? 'PUT' : 'DELETE',
      operation === 'attach' ? member(post, collectionId) : primary(post),
      actor, { id, preflight: false }).then(result => ({ result }), error => ({ error }));
    const one = launch(first, firstId, 'first');
    let two, observed, released;
    try {
      await gate('observe-first-dml');
      if (second !== null) {
        two = launch(second, secondId, 'second');
        await gate('observe-owner-lock-wait');
      }
      observed = true;
    } finally {
      try {
        await gate('release', { result: observed && second !== null ? 'commit' : 'rollback' });
        released = true;
      } finally {
        const attempts = await Promise.all(two ? [one, two] : [one]);
        for (const attempt of attempts) {
          if (attempt.error) this.missing.push('wire:' + stage);
        }
        this.samples.push({ phase: stage, gateConfirmed: observed === true && released === true,
          codes: attempts.map(x => x.result?.code ?? null) });
      }
    }
  }

  async race(stage, first, second, post, id, actor) {
    return this.gatedWrite(stage, first, second, post, id, actor);
  }

  async failAfterDml(stage, operation, post, id, actor) {
    return this.gatedWrite(stage, operation, null, post, id, actor);
  }

  hasObservation(key) {
    const allCheckpoints = (...names) => names.every(name => this.checkpoints.has(name));
    const allGates = (...names) => names.every(name => this.samples.some(x => x.phase === name && x.gateConfirmed === true));
    switch (key) {
      case 'accountCountsAfterBoundary': return allCheckpoints('after-crud-boundary');
      case 'foreignRowsChanged': return allCheckpoints('before-crud', 'after-crud-boundary');
      case 'primaryAndMappingCounts': return allCheckpoints('before-attach', 'after-attach');
      case 'afterCollectionDelete': return allCheckpoints('before-collection-delete', 'after-collection-delete');
      case 'afterUnbookmark': return allCheckpoints('before-collection-delete', 'after-primary-delete');
      case 'afterOrders': return allGates('attach-first', 'unbookmark-first') &&
        allCheckpoints('attach-first-after', 'unbookmark-first-after');
      case 'commitOrders':
      case 'sharedOwnerLockObserved': return allGates('attach-first', 'unbookmark-first');
      case 'rolledBackTransactions': return allGates('rollback');
      case 'rollbackKeptRows': return allGates('rollback') && allCheckpoints('before-rollback', 'after-rollback');
      case 'readyNoopMappings': return allCheckpoints('after-ready-noop');
      case 'matchedVisibleRowsAndTotal': return this.samples.filter(x => x.kind).length === 9;
      case 'afterDetach': return allCheckpoints('after-hidden-detach');
      case 'prematureMembershipDml':
      case 'oldWriterIsolationProven': return this.phases.some(x => x.step === 'premature-assign');
      case 'firstCommitSurvivesSecondFailure': return allGates('second-post-failure') &&
        allCheckpoints('before-second-post-failure', 'after-second-post-failure');
      default: return true;
    }
  }

  async finish() {
    const evidence = {};
    const asked = source => this.req.measurements.filter(x => x.source === source).map(x => x.key);
    for (const source of Object.keys(this.req.sourceBindings)) {
      if (source === 'http') continue;
      try {
        const keys = asked(source).filter(key => this.hasObservation(key));
        if (!keys.length) continue;
        const reply = await this.adapter(source, 'collect', 'final', {
          keys, missingPhases: this.missing, httpReceipt: this.receipt, samples: this.samples,
        });
        const { startedAt, finishedAt } = reply;
        const start = Date.parse(startedAt), finish = Date.parse(finishedAt);
        need(typeof startedAt === 'string' && typeof finishedAt === 'string' &&
          start >= Date.parse(this.start) && finish >= start && finish <= Date.now() && reply.complete === true,
        'witness observation window invalid');
        const values = Object.fromEntries(keys.filter(k => Object.hasOwn(reply.values ?? {}, k))
          .map(k => [k, sanitize(reply.values[k])]));
        if (Object.keys(values).length) evidence[source] = { binding: this.req.sourceBindings[source],
          trial: this.req.trial, receipt: reply.receipt, startedAt, finishedAt, complete: true, values };
      } catch (error) {
        if (!(error instanceof Blocked)) throw error;
        this.missing.push(source);
      }
    }
    const values = Object.fromEntries(asked('http').filter(k => Object.hasOwn(this.values, k)).map(k => [k, this.values[k]]));
    if (Object.keys(values).length) evidence.http = { binding: this.req.sourceBindings.http, trial: this.req.trial,
      complete: true, receipt: this.receipt, startedAt: this.start, finishedAt: new Date().toISOString(), values };
    // Private request IDs are retained even when no coverage field can be completed.
    await writeFile(join(this.directory, this.receipt + '.json'), JSON.stringify({ run: this.req.run, trial: this.req.trial,
      case: this.req.case, target: this.req.target, fixture: this.fixture.receipt, phases: this.phases,
      requests: this.wire.log, samples: this.samples, missing: this.missing, values }), { mode: 0o600, flag: 'wx' });
    return { binding: this.req, status: Object.keys(evidence).length ? 'observed' : 'blocked', evidence };
  }
}

export { Blocked, Failed, need, positive, token };
