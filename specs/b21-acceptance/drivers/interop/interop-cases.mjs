import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { Blocked, need, positive } from './backend-io.mjs';

export const BOOKMARK = 'bookmark-writer-reader-pair';
export const HISTORY = 'revision-writer-reader-pair';

function envelope(r) {
  const j = r.json;
  return r.status === 200 && j?.code === 200 && typeof j.message === 'string' &&
    Object.hasOwn(j,'data') && Object.hasOwn(j,'meta');
}

function noStore(r) {
  const flags = String(r.headers['cache-control'] ?? '').split(',').map(x => x.trim().toLowerCase());
  return same(flags.sort(), ['no-store','private']);
}

function code(r) {
  if (envelope(r)) return 200;
  if (r.status === 200) return null;
  const j = r.json;
  return j?.error === true && j.statusCode === r.status && typeof j.url === 'string' &&
    typeof j.message === 'string' && typeof j.statusMessage === 'string' &&
    typeof j.data?.message === 'string' && j.data?.data === null && j.data?.meta === null &&
    Number.isSafeInteger(j.data?.code) && Math.floor(j.data.code / 100) === r.status
      ? j.data.code : r.status;
}

function member(r, collectionId, expected) {
  if (!envelope(r) || !noStore(r) || r.json.meta !== null || !Array.isArray(r.json.data)) return false;
  const entries = r.json.data.filter(x => x?.collection_id === collectionId);
  return entries.length === 1 && entries[0].contains_post === expected &&
    entries[0].item_count === Number(expected);
}

export async function bookmarks(t) {
  const f = t.fixture;
  const posts = [f.serialPostId, f.attachFirstPostId, f.unbookmarkFirstPostId];
  need(positive(f.collectionId) && posts.every(positive) && new Set(posts).size === 3,
    'isolated collection and three independent post seeds required');
  const id = f.collectionId;
  const attach = (post,step,ref) => t.http('writer',step,'PUT',`/api/v2/posts/${post}/bookmark-collections/${id}`,'owner',undefined,ref);
  const remove = (post,step,ref) => t.http('reader',step,'DELETE',`/api/v2/posts/${post}/bookmarks`,'owner',undefined,ref);
  const list = (role,post,step) => t.http(role,step,'GET',`/api/v2/users/me/bookmark-collections?post_id=${post}`,'owner');
  await t.phase('bookmark-baseline');
  const a = await attach(posts[0],'attach');
  const b = await list('reader',posts[0],'reader-bound');
  await t.phase('bookmark-bound-readback');
  const c = await remove(posts[0],'unbookmark');
  const d = await list('writer',posts[0],'writer-unbound');
  await t.phase('bookmark-unbound-readback');
  const membershipReadbackMatches = envelope(a) && noStore(a) &&
    same(a.json.data,{post_id:posts[0],collection_id:id,in_collection:true,is_bookmarked:true}) &&
    member(b,id,true) && envelope(c) && c.json.data?.post_id === posts[0] &&
    c.json.data?.is_bookmarked === false && member(d,id,false);
  t.httpValues = {attachReadUnbookmarkRead:[a,b,c,d].map(code),membershipReadbackMatches};
  // The same two endpoints receive both business requests. Oracle instrumentation
  // must arm the designated winner while both contend for the same owner row.
  for (const [index,first] of [[1,'attach'],[2,'unbookmark']]) {
    const op = {attach:randomUUID(),unbookmark:randomUUID()};
    await t.phase('bookmark-arm-order',{first,postId:posts[index],requests:op});
    const tasks = await Promise.allSettled([
      attach(posts[index],first+'-race-attach',op.attach),
      remove(posts[index],first+'-race-unbookmark',op.unbookmark)
    ]);
    for (const task of tasks) if (task.status === 'rejected') throw task.reason;
    const after = await list('reader',posts[index],first+'-race-readback');
    t.httpValues.membershipReadbackMatches &&= tasks.every(x => code(x.value) === 200) &&
      member(after,id,first === 'unbookmark');
    await t.phase('bookmark-observe-order',{first,postId:posts[index],requests:op});
    // Preserve one-item count assertions for the next independent seed. The
    // second ordering is last, and only that ordering leaves its own mapping.
  }
}

function body(marker,change) {
  return {content:(`B21 ${marker} ${change} 长正文🙂 `).repeat(140).trimEnd(),
    markdown:change === 2 ? null : `# B21 ${marker}\n\n`+'归档验证🙂 x '.repeat(540).trimEnd()};
}

function digest(text) {
  return typeof text === 'string' ? {bytes: Buffer.byteLength(text),sha256:createHash('sha256').update(text).digest('hex')} : null;
}

function archiveStamp(value) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value) &&
    Number.isFinite(Date.parse(value));
}

function page(r, n, prior, more) {
  const row = r.json?.data?.[0];
  return envelope(r) && noStore(r) && Array.isArray(r.json.data) && r.json.data.length === 1 &&
    row && same(Object.keys(row).sort(),['archived_at','content','markdown','revision_no']) &&
    row.revision_no === n && archiveStamp(row.archived_at) && row.content === prior.content &&
    row.markdown === prior.markdown && same(r.json.meta,{has_next:more,next_before_revision_no:more?n:null});
}

export async function revisions(t) {
  const f = t.fixture;
  need(positive(f.postId) && typeof f.original?.content === 'string' &&
    typeof f.original?.markdown === 'string' && Buffer.byteLength(f.original.markdown) > 4000,
    'seeded prior full LOBs required');
  const first = body(t.req.trial,1);
  const second = body(t.req.trial,2);
  const path = `/api/v2/posts/${f.postId}`;
  await t.phase('history-baseline',{original:{content:digest(f.original.content),markdown:digest(f.original.markdown)}});
  const one = await t.http('writer','edit-1','PATCH',path,'owner',first);
  if (!envelope(one)) {
    t.httpValues = {revisionPagesMatch:false};
    throw new Blocked('first edit did not commit a usable revision');
  }
  const two = await t.http('writer','edit-2','PATCH',path,'owner',second);
  if (!envelope(two)) {
    t.httpValues = {revisionPagesMatch:false};
    throw new Blocked('second edit did not commit a usable revision');
  }
  const read = (step,actor,cursor) => t.http('reader',step,'GET',
    path+'/revisions?limit=1'+(cursor===undefined?'':'&before_revision_no='+cursor),actor);
  const author = await read('author-page-1','owner');
  // Use the actual continuation issued by the reader, never a synthesized cursor.
  const cursor = author.json?.meta?.next_before_revision_no;
  if (!positive(cursor)) {
    t.httpValues = {revisionPagesMatch:false};
    throw new Blocked('missing usable continuation from reader');
  }
  const authorNext = await read('author-page-2','owner',cursor);
  const moderator = await read('moderator-page-1','reviewer');
  const modCursor = moderator.json?.meta?.next_before_revision_no;
  if (!positive(modCursor)) {
    t.httpValues = {revisionPagesMatch:false};
    throw new Blocked('missing authorized moderator continuation');
  }
  const modNext = await read('moderator-page-2','reviewer',modCursor);
  await t.phase('history-remove-assignment',{postId:f.postId});
  const denied = await read('moderator-denied-old-cursor','reviewer',modCursor);
  t.httpValues = {writesAndReads:[one,two,author,modNext,denied].map(code),
    revisionPagesMatch:code(denied)===40401 && page(author,2,first,true) && page(authorNext,1,f.original,false) &&
      page(moderator,2,first,true) && page(modNext,1,f.original,false) && noStore(denied)};
  // Only digests and lengths cross the independent evidence interface.
  await t.phase('history-verify',{prior:[f.original,first].map(row => ({
    content:digest(row.content),markdown:digest(row.markdown)}))});
}
