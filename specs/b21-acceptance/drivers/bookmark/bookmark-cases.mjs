import { Blocked, Failed, need, positive, codes, collection, bookmarks, member, primary, query } from './bookmark-io.mjs';

const collectionBy = id => collection + '/' + id;
const filter = id => query(bookmarks, { collection_id: id });
const probe = post => query(collection, { post_id: post });
const get = (m, step, path, actor, options) => m.call(step, 'GET', path, actor, options);
const put = (m, step, post, id, actor, options) => m.call(step, 'PUT', member(post, id), actor, options);
const detach = (m, step, post, id, actor, options) => m.call(step, 'DELETE', member(post, id), actor, options);
const unbookmark = (m, step, post, actor, options) => m.call(step, 'DELETE', primary(post), actor, options);
const success = r => {
  if (r.code !== 200) throw new Failed('phase did not return an ordinary success');
  return r.data;
};
const array = data => {
  if (!Array.isArray(data)) throw new Failed('list response shape');
  return data;
};
const entry = (r, id) => {
  const item = array(success(r)).find(x => x?.collection_id === id);
  if (!item) throw new Failed('expected own collection missing');
  return item;
};
const integer = n => Number.isSafeInteger(n) && n >= 0;
const shape = (r, post, id) => {
  const result = success(r);
  if (!result || result.post_id !== post || result.collection_id !== id || result.in_collection !== false) {
    throw new Failed('detach receipt does not match this fixture');
  }
  return Object.keys(result).sort().map(k => ['collection_id','in_collection','post_id','is_bookmarked'].includes(k) ? k : '[unexpected field]');
};

async function crud(m) {
  const label = 'b21-' + m.receipt.slice(0, 14);
  const create = (step, actor, body) => m.call(step, 'POST', collection, actor, { body });
  await m.checkpoint('before-crud');
  await m.measure('crud', async () => {
    const list = await get(m, 'crud-list', collection);
    array(success(list));
    const add = await create('crud-create', 'owner', { name: label });
    const id = success(add)?.collection_id;
    if (!positive(id)) throw new Failed('create receipt has no collection ID');
    const body = { name: label + '-renamed', sort_order: -9, icon_key: 'heart', description: 'isolated fixture' };
    const patch = await m.call('crud-patch', 'PATCH', collectionBy(id), 'owner', { body });
    const changed = success(patch);
    if (changed?.collection_id !== id || !Object.entries(body).every(([key, value]) => changed[key] === value)) throw new Failed('restyle receipt mismatch');
    const del = await m.call('crud-delete', 'DELETE', collectionBy(id));
    success(del);
    if (array(success(await get(m, 'crud-read-back', collection))).some(x => x?.collection_id === id)) throw new Failed('deleted collection still listed');
    return codes([list, add, patch, del]);
  });
  await m.measure('conflicts', async () => {
    const cap = array(success(await get(m, 'limit-seed', collection, 'cap')));
    const foreign = array(success(await get(m, 'other-seed', collection, 'other')));
    need(cap.length === 49 && foreign.length === 0, 'boundary fixtures require 49 and zero collections');
    // Check the duplicate while there is still room, so a generic cap
    // conflict cannot masquerade as a duplicate-name check.
    need(typeof cap[0]?.name === 'string' && cap[0].name.length > 0, 'boundary seed lacks an existing name');
    const duplicate = await create('duplicate-before-cap', 'cap', { name: cap[0].name });
    success(await create('cap-fill', 'cap', { name: label }));
    const limit = await create('cap-reject', 'cap', { name: label + '-extra' });
    success(await create('same-name-other-owner', 'other', { name: label }));
    await m.checkpoint('after-crud-boundary');
    return codes([duplicate, limit]);
  });
  await m.measure('invalid', async () => codes([
    await create('invalid-icon', 'owner', { name: label, icon_key: 'invalid-icon' }),
    await create('invalid-blank-name', 'owner', { name: ' ' }),
    await create('invalid-sort', 'owner', { name: label, sort_order: 100001 }),
  ]));
  // Independently record the separate overlong-name case without changing the
  // frozen array of three HTTP checks.
  await m.measure('invalid', async () => {
    const measured = m.values.invalid;
    const long = await create('invalid-overlong-name', 'owner', { name: 'x'.repeat(41) });
    if (long.code !== 40001) throw new Failed('overlong name allowed');
    if (!Array.isArray(measured)) throw new Blocked('other invalid observations unavailable');
    return measured;
  });
}

async function manyToMany(m) {
  const [post, first, second, empty, foreign, deleted, hidden] =
    ['post','collection','secondCollection','emptyCollection','foreignCollection','deletedPost','hiddenPost'].map(x => m.id(x));
  await m.checkpoint('before-attach', { post, collections: [first, second] });
  await m.measure('attachAndDenials', async () => codes([
    await put(m, 'attach-first', post, first),
    await put(m, 'attach-second', post, second),
    await put(m, 'foreign-denied', post, foreign),
    await put(m, 'deleted-denied', deleted, first),
    await put(m, 'hidden-denied', hidden, first),
  ]));
  await m.measure('contains', async () => {
    const result = await get(m, 'contains-probe', probe(post));
    return [first, second, empty].map(id => {
      const flag = entry(result, id).contains_post;
      return typeof flag === 'boolean' ? flag : null;
    });
  });
  await m.checkpoint('after-attach', { post, collections: [first, second] });
}

async function cascade(m) {
  const post = m.id('post'), id = m.id('collection'), other = m.id('secondCollection');
  await m.checkpoint('before-collection-delete', { post, collections: [id, other] });
  await m.measure('deleteCodes', async () => {
    const remove = await m.call('delete-collection', 'DELETE', collectionBy(id));
    await m.checkpoint('after-collection-delete', { post, collection: id, remainingCollection: other });
    const primaryResponse = await unbookmark(m, 'delete-primary', post);
    await m.checkpoint('after-primary-delete', { post, remainingCollection: other });
    return codes([remove, primaryResponse]);
  });
}

async function readiness(m) {
  await m.measure('readyResults', async () => codes([
    await get(m, 'ready-unfiltered', bookmarks),
    await get(m, 'ready-collection', filter(m.id('collection'))),
    await get(m, 'ready-unassigned', filter('unassigned')),
    await get(m, 'ready-invalid', filter('00')),
    await get(m, 'ready-foreign', filter(m.id('foreignCollection'))),
    await get(m, 'ready-missing', filter(m.id('missingCollection'))),
  ]));
  await m.measure('absentResults', async () => {
    const options = { site: m.endpoint('absent') };
    return codes([
      await get(m, 'absent-unfiltered', bookmarks, 'owner', options),
      await get(m, 'absent-collections', collection, 'owner', options),
      await get(m, 'absent-filtered', filter('unassigned'), 'owner', options),
    ]);
  });
}

async function identityAndLimit(m) {
  await m.measure('codes', async () => {
    const payload = { body: { name: 'isolated-denied-' + m.receipt.slice(0, 12) } };
    // Anonymous cannot be used for legitimate state change; the deliberately
    // rejected request is still scoped to the configured isolated service.
    need(m.fixture.disposableWrites === true, 'denied write fixture required');
    const anonymous = await m.call('without-session', 'POST', collection, null, payload);
    await m.identity('revoked');
    await m.identity('owner');
    need(m.fixture.actors.owner.userId === m.fixture.actors.revoked.userId &&
      m.fixture.actors.owner.tokenEnv !== m.fixture.actors.revoked.tokenEnv &&
      /^sess_[a-zA-Z0-9-]{1,80}$/.test(m.fixture.sessionId), 'separate disposable session of the same owner required');
    for (const [actor, isCurrent] of [['owner', false], ['revoked', true]]) {
      const sessions = array(success(await get(m, actor + '-session-list', '/api/v2/auth/sessions', actor)));
      need(sessions.some(x => x?.session_id === m.fixture.sessionId && x.is_current === isCurrent), 'revoke session identity not established');
    }
    success(await m.call('revoke-fixture-session', 'DELETE', '/api/v2/auth/sessions/' + encodeURIComponent(m.fixture.sessionId)));
    const revoked = await m.call('after-revocation', 'POST', collection, 'revoked', payload);
    await m.identity('limited');
    await m.adapter('control', 'action', 'arm-rate-limit', { actor: 'limited', method: 'POST', route: 'collection-create' });
    const limited = await m.call('exhausted-tier', 'POST', collection, 'limited', payload);
    const headerNames = ['ratelimit-limit','ratelimit-remaining','ratelimit-reset','retry-after'];
    m.values.limitedHeaders = headerNames.filter(name => /^\d+$/.test(String(limited.headers[name] ?? '')));
    return codes([anonymous, revoked, limited]);
  });
}

async function visibility(m) {
  await m.measure('afterChanges', async () => {
    const results = [];
    for (const stage of ['unfollow', 'block', 'soft-delete']) {
      const post = m.id(stage + 'Post'), id = m.id(stage + 'Collection'), author = m.id(stage + 'Author');
      const before = entry(await get(m, stage + '-before', probe(post)), id);
      if (before.contains_post !== true || before.item_count !== 1) throw new Blocked('visibility seed not established');
      if (stage === 'unfollow') success(await m.call(stage, 'DELETE', `/api/v2/users/${author}/followers`));
      else {
        const actor = stage === 'block' ? 'blockingAuthor' : 'deletingAuthor';
        await m.identity(actor);
        need(m.fixture.actors[actor].userId === author && author !== m.fixture.actors.owner.userId,
          'fixture author does not match requested isolated relationship');
        const path = stage === 'block' ? `/api/v2/users/me/blocks/${m.fixture.actors.owner.userId}` : `/api/v2/posts/${post}`;
        success(await m.call(stage, stage === 'block' ? 'POST' : 'DELETE', path, actor));
      }
      const after = entry(await get(m, stage + '-after-probe', probe(post)), id);
      const rows = await get(m, stage + '-after-filter', filter(id));
      const visible = array(success(rows));
      const total = rows.meta?.total;
      results.push([integer(after.item_count) ? after.item_count : null,
        typeof after.contains_post === 'boolean' ? after.contains_post : null,
        integer(total) && total >= visible.length ? total : null]);
    }
    return results;
  });
  await m.measure('groupOnlyCode', async () =>
    (await put(m, 'group-only-denied', m.id('groupOnlyPost'), m.id('collection'))).code);
}

async function legacy(m) {
  await m.measure('schemaStates', async () => {
    const results = [];
    for (const state of ['absent','partial','local-object','public-synonym','unknown-ledger']) {
      try {
        const site = m.endpoint(state);
        results.push(await unbookmark(m, state + '-legacy-delete', m.id(state + 'Post'), 'owner', { site }));
      } catch (error) {
        if (!(error instanceof Blocked)) throw error;
        m.missing.push(state);
      }
    }
    need(results.length === 5, 'complete schema matrix unavailable');
    return codes(results);
  });
  await m.measure('readyNoopAndDenied', async () => {
    const noOp = await unbookmark(m, 'ready-noop', m.id('noOpPost'));
    await m.checkpoint('after-ready-noop', { post: m.id('noOpPost') });
    return codes([
      noOp,
      await unbookmark(m, 'ready-hidden', m.id('hiddenPost')),
      await unbookmark(m, 'ready-deleted', m.id('deletedPost')),
    ]);
  });
}

async function pagination(m) {
  const id = m.id('collection');
  const seed = m.fixture.filter;
  await m.measure('validKinds', async () => {
    need(typeof seed?.q === 'string' && seed.q.length > 0 && seed.q.length <= 100 &&
      ['newest','oldest','popular'].includes(seed.sort) &&
      ['home','following','mentions'].includes(seed.timeline), 'dedicated searchable page fixture missing');
    const samples = [];
    const status = [];
    for (const [kind, filterId] of [['all', null], ['unassigned', 'unassigned'], ['selected', id]]) {
      for (const page of [1, 1.5, 2.5]) {
        const pageSize = 2.5;
        const fields = { q: seed.q, sort: seed.sort, timeline: seed.timeline, page, page_size: pageSize };
        if (filterId !== null) fields.collection_id = filterId;
        const r = await get(m, `page-${kind}-${page}`, query(bookmarks, fields));
        if (page === 1) status.push(r.code);
        const rows = array(success(r));
        if (!rows.every(item => positive(item?.post_id))) throw new Failed('invalid paginated post IDs');
        const meta = r.meta ?? {};
        const sample = { kind, collection: filterId, page, pageSize, ids: rows.map(x => x.post_id),
          total: integer(meta.total) ? meta.total : null, next: typeof meta.has_next === 'boolean' ? meta.has_next : null,
          observedPage: typeof meta.page === 'number' ? meta.page : null,
          observedSize: typeof meta.page_size === 'number' ? meta.page_size : null };
        samples.push(sample);
        m.samples.push(sample);
      }
    }
    m.values.hasNextUsesFilteredTotal = samples.every(s => s.total !== null && s.next === (s.page * s.pageSize < s.total));
    m.values.decimalPagingPreserved = samples.every(s => s.observedPage === s.page && s.observedSize === s.pageSize);
    return status;
  });
  await m.measure('malformedCodes', async () => codes([
    await get(m, 'duplicate-filter', bookmarks + '?collection_id=1&collection_id=unassigned'),
    await get(m, 'non-ascii-filter', filter('１')),
    await get(m, 'non-positive-filter', filter('0')),
  ]));
}

async function hiddenDetach(m) {
  const post = m.id('hiddenPost'), id = m.id('collection');
  await m.measure('detachCodes', async () => {
    const hidden = await detach(m, 'detach-hidden', post, id);
    const absent = await detach(m, 'detach-absent-mapping', post, id);
    await m.checkpoint('after-hidden-detach', { post, collection: id });
    await m.measure('detachShapes', () => [shape(hidden, post, id), shape(absent, post, id)]);
    return codes([hidden, absent]);
  });
  try {
    const site = m.endpoint('mixed-writers');
    const result = await put(m, 'premature-assign', m.id('mixedPost'), m.id('mixedCollection'), 'owner', { site });
    m.samples.push({ phase: 'premature-assign', code: result.code });
  } catch (error) {
    if (!(error instanceof Blocked)) throw error;
    m.missing.push('mixed-writers');
  }
}

async function singlePost(m) {
  const id = m.id('collection'), first = m.id('post'), second = m.id('secondPost');
  need(first !== second, 'two distinct isolated posts required');
  await m.measure('repeatCodes', async () => {
    const results = [];
    for (const [prefix, post] of [['first', first], ['second', second]]) {
      const attach = await put(m, prefix + '-attach', post, id);
      const attachRepeat = await put(m, prefix + '-attach-repeat', post, id);
      const remove = await detach(m, prefix + '-detach', post, id);
      const removeRepeat = await detach(m, prefix + '-detach-repeat', post, id);
      for (const response of [attach, attachRepeat]) {
        const data = success(response);
        if (data?.post_id !== post || data.collection_id !== id ||
          data.in_collection !== true || data.is_bookmarked !== true) throw new Failed('assignment receipt mismatch');
      }
      for (const response of [remove, removeRepeat]) {
        if (shape(response, post, id).join(',') !== 'collection_id,in_collection,post_id') throw new Failed('detach receipt mismatch');
      }
      results.push(codes([attach, attachRepeat, remove, removeRepeat]));
    }
    if (results[0].some((code, i) => results[1][i] !== code)) throw new Failed('post receipts differ');
    return results[0];
  });
  // The first post commits independently. The second phase is meaningful
  // only with a protected after-DML failure, which the race helper provides.
  await m.measure('second-failure', async () => {
    success(await put(m, 'independent-first-commit', first, id));
    await m.checkpoint('before-second-post-failure', { post: first, collection: id });
    await m.failAfterDml('second-post-failure', 'attach', second, id, 'owner');
    await m.checkpoint('after-second-post-failure', { post: first, secondPost: second, collection: id });
    return true;
  });
}

async function concurrency(m) {
  for (const [stage, first, second] of [['attach-first','attach','unbookmark'], ['unbookmark-first','unbookmark','attach']]) {
    await m.measure(stage, async () => {
      const post = m.id(stage + 'Post'), id = m.id(stage + 'Collection');
      await m.race(stage, first, second, post, id, 'owner');
      await m.checkpoint(stage + '-after', { post, collection: id });
      return true;
    });
  }
  await m.measure('rollback', async () => {
    const post = m.id('rollbackPost'), id = m.id('rollbackCollection');
    await m.checkpoint('before-rollback', { post, collection: id });
    await m.failAfterDml('rollback', 'attach', post, id, 'owner');
    await m.checkpoint('after-rollback', { post, collection: id });
    return true;
  });
}

export const CASES = new Map([
  ['crud-limits-and-uniqueness', crud],
  ['many-to-many-and-auto-bookmark', manyToMany],
  ['delete-collection-vs-unbookmark-cascade', cascade],
  ['bookmark-list-collection-filter-and-readiness', readiness],
  ['authentication-and-transfer-limit', identityAndLimit],
  ['concurrent-assignment-and-unbookmark', concurrency],
  ['visibility-changes-after-assignment', visibility],
  ['legacy-unbookmark-schema-boundary', legacy],
  ['filtered-pagination-and-invalid-key', pagination],
  ['hidden-detach-and-rollout', hiddenDetach],
  ['single-post-assignment-boundary', singlePost],
]);
