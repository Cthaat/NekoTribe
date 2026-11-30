import { isDeepStrictEqual as same } from 'node:util';
import { observeChannelPair } from './thread-ws.mjs';

export const ROOT = 'thread-root-first-and-next';
export const HIDDEN = 'thread-hidden-root-and-target';
export const CREATE = 'thread-create-rollback';
export const FORWARD = 'forward-projection';
export const SCHEMA = 'thread-schema-partial';

const utc6 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const id = n => Number.isSafeInteger(n) && n > 0;
const path = channel => '/api/v2/chat/channels/' + channel + '/messages';
const thread = (channel, root) => path(channel) + '/' + root + '/thread';
const code = r => r.json?.error === true ? r.json.data?.code : r.json?.code;
const ok = r => r.status === 200 && code(r) === 200;
const privateCache = r => same(String(r.headers['cache-control']).toLowerCase().split(',').map(x => x.trim()).sort(), ['no-store', 'private']);
const refused = (r, status) => r.status === status && code(r) === status * 100 + 1 &&
  (r.json?.error === true ? r.json.data : r.json)?.data === null &&
  (r.json?.error === true ? r.json.data : r.json)?.meta === null;
const mark = (ctx, label) => 'B22 ' + ctx.request.trial + ' ' + label;
const message = r => r.json?.data;
const creator = (r, channel) => ok(r) && id(message(r)?.message_id) && message(r).channel_id === channel;

function pageShape(r, fixture, offset, pageSize) {
  const {root, replies} = r.json?.data ?? {};
  const meta = r.json?.meta;
  const end = offset + pageSize;
  const expected = fixture.replyIds.slice(offset, end);
  const more = end < fixture.replyIds.length;
  if (!ok(r) || !privateCache(r) || root?.message_id !== fixture.rootId || root.thread_root_id !== null ||
      root.thread_reply_count !== fixture.replyIds.length || !Array.isArray(replies) ||
      !same(replies.map(row => row.message_id), expected) || !meta ||
      !same(Object.keys(meta).sort(), ['has_next', 'next_before']) || meta.has_next !== more) return false;
  const last = replies.at(-1);
  const cursor = more && last ? {before_at:last.created_at, before_id:last.message_id} : null;
  return same(meta.next_before, cursor) && utc6.test(root.created_at) &&
    replies.every(row => row.thread_root_id === fixture.rootId && row.thread_reply_count === 0 &&
      utc6.test(row.created_at) && (row.reply_to?.message_id ?? null) === fixture.quotes[row.message_id]) &&
    (root.reply_to?.message_id ?? null) === fixture.quotes[fixture.rootId];
}

function stableFields(row) {
  return ['message_id', 'channel_id', 'content', 'message_type', 'is_deleted'].map(key => row[key]);
}

export async function pages(ctx) {
  const f = ctx.fixture;
  ctx.need(id(f.channelId) && id(f.rootId) && Array.isArray(f.replyIds) && f.replyIds.length === 3 &&
    f.replyIds.every(id) && new Set(f.replyIds).size === 3 && !f.replyIds.includes(f.rootId) &&
    f.quotes && [f.rootId, ...f.replyIds].every(key => Object.hasOwn(f.quotes, key)) &&
    id(f.ordinaryId) && id(f.ordinaryQuoteId), 'missing seeded thread, ordering or quote fixture');
  const producer = ctx.endpoint(f.enabled);
  const consumer = ctx.endpoint(f.consumer ?? f.enabled);
  ctx.need(producer.backend === ctx.stacks[0] && consumer.backend === ctx.stacks.at(-1),
    'cursor producer and consumer must match direction');
  await ctx.io.owner('reader', producer);
  await ctx.io.owner('reader', consumer);
  const base = thread(f.channelId, f.rootId) + '?limit=2';
  const first = await ctx.http('GET', base, 'reader', producer, 'thread-first');
  let observed = pageShape(first, f, 0, 2);
  if (observed) {
    const rows = first.json.data.replies;
    observed = rows[0].created_at === rows[1].created_at && rows[0].message_id > rows[1].message_id;
  }
  if (observed) {
    const requestNext = cursor => ctx.http('GET',
      base + '&' + new URLSearchParams({before_at:cursor.before_at, before_id:String(cursor.before_id)}),
      'reader', consumer, 'thread-next');
    let second;
    if (ctx.stacks.length === 2) {
      let helper;
      try { helper = await import('../search/continue-page.mjs'); }
      catch { ctx.need(false, 'shared continuePage module unavailable'); }
      const mapped = r => ({
        run:ctx.request.run, trial:ctx.request.trial, stack:r.site.backend, head:r.site.head,
        deploymentReceipt:ctx.request.deploymentReceipts[r.site.backend], actor:'reader',
        request:r.id, status:r.status, json:r.json
      });
      await helper.continuePage('thread', {...ctx.request, actor:'reader'}, mapped(first), async cursor => {
        second = await requestNext(cursor);
        return mapped(second);
      });
    } else {
      second = await requestNext(first.json.meta.next_before);
    }
    observed = pageShape(second, f, 2, 2) &&
      second.json.data.replies[0].created_at < first.json.data.replies.at(-1).created_at;
    if (observed) {
      const legacy = await ctx.http('GET', path(f.channelId) + '?page=1&page_size=100',
        'reader', consumer, 'legacy-thread-list');
      const legacyRows = Array.isArray(legacy.json?.data) ? legacy.json.data : [];
      const old = legacyRows.find(row => row.message_id === f.ordinaryId);
      observed = ok(legacy) && old?.reply_to?.message_id === f.ordinaryQuoteId &&
        (old.thread_root_id ?? null) === null &&
        [first.json.data.root, ...first.json.data.replies, ...second.json.data.replies].every(row =>
          legacyRows.some(item => same(stableFields(item), stableFields(row))));
    }
  }
  ctx.fact('http', 'rootRepliesCountAndContinuation', observed);
}

const hiddenCases = ['wrong-channel', 'hidden-root', 'soft-deleted-root', 'pre-join-root',
  'child-as-root', 'public-nonmember', 'outbound-block', 'inbound-block'];

export async function hidden(ctx) {
  const fixture = ctx.fixture;
  const site = ctx.endpoint(fixture.enabled);
  const checked = {};
  for (const scenario of hiddenCases) {
    const row = fixture.hidden?.[scenario];
    if (!row || !id(row.channelId) || !id(row.rootId) || !row.actor) continue;
    const label = 'hidden-' + scenario;
    const read = await ctx.http('GET', thread(row.channelId, row.rootId), row.actor, site, label + '-get');
    const write = await ctx.http('POST', path(row.channelId), row.actor, site, label + '-post',
      {content:mark(ctx, label), thread_root_id:row.rootId});
    checked[scenario] = [refused(read, 404), refused(write, 404)];
  }
  ctx.detail.hiddenRefusals = checked;
  if (Object.keys(checked).length === hiddenCases.length) {
    ctx.fact('http', 'readAndPostRefusals', Object.values(checked).flat().every(Boolean));
  } else if (Object.values(checked).flat().includes(false)) {
    ctx.fact('http', 'readAndPostRefusals', false);
  }
}

async function normalControls(ctx, site, f, withAttachment) {
  ctx.need(id(f.channelId) && id(f.rootId), 'normal channel/root fixture unavailable');
  if (withAttachment) ctx.need(id(f.attachmentId), 'owned attachment control unavailable');
  const post = (label, data) => ctx.http('POST', path(f.channelId), 'writer', site, label,
    {content:mark(ctx, label), ...data});
  const ordinary = await post('ordinary-reply', {reply_to_message_id:f.rootId});
  const child = await post('thread-child', {thread_root_id:f.rootId, reply_to_message_id:f.rootId});
  const attachment = withAttachment ? await post('attachment-control', {media_ids:[f.attachmentId]}) : null;
  const legacy = await ctx.http('GET', path(f.channelId) + '?page=1&page_size=100', 'reader', site, 'ordinary-list');
  const detail = await ctx.http('GET', thread(f.channelId, f.rootId), 'reader', site, 'normal-thread-detail');
  const ordinaryId = message(ordinary)?.message_id;
  const childId = message(child)?.message_id;
  const attachmentId = message(attachment ?? {})?.message_id;
  const list = Array.isArray(legacy.json?.data) ? legacy.json.data : [];
  const replies = Array.isArray(detail.json?.data?.replies) ? detail.json.data.replies : [];
  const observed = creator(ordinary, f.channelId) && creator(child, f.channelId) && ordinaryId !== childId &&
    message(ordinary).reply_to?.message_id === f.rootId && (message(ordinary).thread_root_id ?? null) === null &&
    message(child).thread_root_id === f.rootId && message(child).reply_to?.message_id === f.rootId &&
    (!withAttachment || (creator(attachment, f.channelId) &&
      message(attachment).media?.some?.(item => item.media_id === f.attachmentId))) &&
    ok(legacy) && list.some(row => row.message_id === ordinaryId && row.reply_to?.message_id === f.rootId) &&
    list.some(row => row.message_id === childId) && ok(detail) && detail.json.data?.root?.message_id === f.rootId &&
    replies.some(row => row.message_id === childId && row.thread_root_id === f.rootId) &&
    !replies.some(row => row.message_id === ordinaryId);
  return {observed:Boolean(observed), ordinaryId, childId, attachmentId};
}

async function forwardRefusals(ctx, site, f, label) {
  ctx.need(id(f.channelId) && id(f.rootId) && id(f.absentId) && f.absentId !== f.rootId,
    'forward existing and absent source fixtures required');
  const cases = [
    {forward_from_message_id:f.rootId},
    {forward_from_message_id:f.rootId, content:mark(ctx, label)},
    {forward_from_message_id:null},
    {forward_from_message_id:f.absentId},
    {forward_from_message_id:f.absentId, content:mark(ctx, label)}
  ];
  const result = [];
  for (const [i, body] of cases.entries()) {
    const r = await ctx.http('POST', path(f.channelId), 'writer', site, label + '-' + i, body);
    result.push(refused(r, 400) ? code(r) : null);
  }
  return result;
}

export async function forward(ctx) {
  const f = ctx.fixture;
  const site = ctx.endpoint(f.enabled);
  const codes = await forwardRefusals(ctx, site, f, 'no-forward');
  ctx.fact('http', 'refusalCodes', codes.slice(3).every(value => value === 40001) ? codes.slice(0, 3) : codes);
  const controls = await normalControls(ctx, site, f, true);
  ctx.fact('http', 'ordinarySendAndReplyControls', controls.observed);
  await socketRoutes(ctx, true);
}

async function socketRoutes(ctx, forForward) {
  for (const mode of ['local', 'redis']) {
    const route = ctx.fixture.delivery?.[mode];
    if (!route || !id(route.channelId) || !id(route.rootId) || !Number.isInteger(route.windowMs) ||
        route.windowMs < 500 || route.windowMs > 10000) continue;
    try {
      const logStart = ctx.log.length;
      const wire = await observeChannelPair(ctx, {...route, mode}, sender => forForward
        ? forwardRefusals(ctx, sender, route, 'ws-' + mode + '-no-forward')
        : normalControls(ctx, sender, route, false));
      const hits = wire.sockets.map(socket => forForward ? socket.frames.length : socket.frames.filter(frame =>
        frame.messageId === wire.result.childId && frame.threadRootId === route.rootId).length);
      ctx.detail[mode] = {
        sockets:wire.sockets.map(s => ({request:s.request, endpoint:s.endpoint})),
        actionRequests:ctx.log.slice(logStart).filter(row => row.method === 'POST').map(row => row.request),
        hits,
        ...(forForward ? {refused:wire.result.every(code => code === 40001)} :
          {bothReceived:hits.every(n => n === 1), normalWriteAndRead:wire.result.observed})
      };
      if (forForward && hits.some(n => n > 0)) ctx.fact('ws-' + mode, 'forwardEvents', Math.max(...hits));
      // Positive certification includes independent delivery origin and drained coverage.
      // This is checked when merging the separately supplied witness.
    } catch (error) {
      ctx.noteError(error, 'ws-' + mode);
    }
  }
}

export async function create(ctx) {
  const f = ctx.fixture;
  const site = ctx.endpoint(f.enabled);
  const controls = await normalControls(ctx, site, f, false);
  ctx.detail.normalWriteAndRead = controls.observed;
  if (!controls.observed) ctx.fact('http', 'writeLegacyReadAndPrivateAttachmentMatrix', false);
  if (id(f.otherRootChildId)) {
    const r = await ctx.http('POST', path(f.channelId), 'writer', site, 'cross-root',
      {content:mark(ctx, 'cross-root'), thread_root_id:f.rootId, reply_to_message_id:f.otherRootChildId});
    ctx.detail.crossRoot404 = refused(r, 404);
    if (!ctx.detail.crossRoot404) ctx.fact('http', 'writeLegacyReadAndPrivateAttachmentMatrix', false);
  }
  if (f.mutedActor) {
    const r = await ctx.http('POST', path(f.channelId), f.mutedActor, site, 'muted',
      {content:mark(ctx, 'muted'), thread_root_id:f.rootId});
    ctx.detail.muted403 = refused(r, 403);
    if (!ctx.detail.muted403) ctx.fact('http', 'writeLegacyReadAndPrivateAttachmentMatrix', false);
  }
  await socketRoutes(ctx, false);
}

export async function schema(ctx) {
  const f = ctx.fixture;
  ctx.need(id(f.channelId) && id(f.rootId), 'schema readiness fixture unavailable');
  const stages = ['missing-column', 'wrong-self-fk', 'missing-index'];
  const observed = {};
  for (const shape of stages) {
    if (!f.broken?.[shape]) continue;
    const site = ctx.endpoint(f.broken[shape]);
    const get = await ctx.http('GET', thread(f.channelId, f.rootId), 'reader', site, shape + '-read');
    const post = await ctx.http('POST', path(f.channelId), 'writer', site, shape + '-write',
      {content:mark(ctx, shape), thread_root_id:f.rootId});
    observed[shape] = refused(get, 503) && refused(post, 503);
  }
  if (f.disabled) {
    const site = ctx.endpoint(f.disabled);
    const get = await ctx.http('GET', thread(f.channelId, f.rootId), 'reader', site, 'flag-off-thread-read');
    const post = await ctx.http('POST', path(f.channelId), 'writer', site, 'flag-off-ordinary',
      {content:mark(ctx, 'flag-off-ordinary'), reply_to_message_id:f.rootId});
    const list = await ctx.http('GET', path(f.channelId) + '?page=1&page_size=100',
      'reader', site, 'flag-off-list');
    observed.disabled = get.status === 404 && creator(post, f.channelId) &&
      message(post).reply_to?.message_id === f.rootId && (message(post).thread_root_id ?? null) === null &&
      ok(list) && list.json?.data?.some?.(item => item.message_id === message(post).message_id);
  }
  ctx.detail.schemaRequests = observed;
  if (Object.keys(observed).length === 4 || Object.values(observed).includes(false)) {
    ctx.fact('http', 'enabledFailsAndLegacyUnaffected', Object.values(observed).every(Boolean));
  }
}

export const cases = new Map([[ROOT,pages], [HIDDEN,hidden], [CREATE,create], [FORWARD,forward], [SCHEMA,schema]]);
