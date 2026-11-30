import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';

const MAX = 999999999999999;
const maxTitle = 256;
const maxContent = 65536;
const docKind = 'group_knowledge_doc';
const documentHeader = 'x-neko-knowledge-capability';
const documentCapability = 'group-knowledge-doc-v1';
const publicTermsPhrases = ['接受条款','账户责任','用户行为','终止服务',
  'Acceptance of Terms','Account Responsibilities','User Conduct','Termination of Service'];
const hex = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const conv = '/api/v2/ai/conversations';
const collectionTemplate = '/api/v2/groups/{id}/knowledge-docs';
const itemTemplate = collectionTemplate + '/{doc_id}';
const id = n => Number.isSafeInteger(n) && n > 0 && n <= MAX;
const groupPath = group => '/api/v2/groups/' + group;
const docs = group => groupPath(group) + '/knowledge-docs';
const doc = (group, docId) => docs(group) + '/' + docId;
export const businessCode = response => response.json?.error === true ? response.json.data?.code : response.json?.code;

const ok = r => r?.status === 200 && r.json?.code === 200 &&
  typeof r.json.message === 'string' && Object.hasOwn(r.json, 'data') && Object.hasOwn(r.json, 'meta');
const data = r => r.json.data;
const noStore = r => same(String(r.headers['cache-control']).toLowerCase().split(',')
  .map(value => value.trim()).sort(), ['no-store', 'private']);
function errorCode(r, status) {
  const body = r.json?.error === true ? r.json.data : r.json;
  return r.status === status && businessCode(r) === status * 100 + 1 &&
    body?.data === null && body?.meta === null;
}
function managementError(r, status, route) {
  return errorCode(r, status) && r.json?.error === true && r.json.statusCode === status &&
    r.json.url === route && noStore(r);
}
function document(r, group, docId, revision, expected = {}) {
  const fields = ['content','created_at','doc_id','group_id','revision','title','updated_at'];
  if (!ok(r) || !noStore(r) || !r.json.data || !same(Object.keys(data(r)).sort(), fields) ||
      r.json.meta !== null) return false;
  const d = data(r);
  return d.group_id === group && id(d.doc_id) && (docId === null || d.doc_id === docId) &&
    d.revision === revision && typeof d.title === 'string' && typeof d.content === 'string' &&
    Number.isFinite(Date.parse(d.created_at)) && Number.isFinite(Date.parse(d.updated_at)) &&
    Object.entries(expected).every(([key, value]) => d[key] === value);
}
function marker(ctx, label) {
  return 'B23DOC-' + ctx.request.trial + '-' + label;
}
async function createDoc(ctx, endpoint, group, label, fields = {}) {
  const text = {title:marker(ctx, label), content:marker(ctx, label) + ' e\u0301', ...fields};
  const result = await ctx.http(label, 'POST', docs(group), 'owner', text, endpoint);
  ctx.assert(document(result, group, null, 1, text), 'create revision/text receipt');
  return data(result);
}
async function transfer(ctx, endpoint, group, label) {
  const next = ctx.io.actor('successor').userId;
  ctx.need(id(next) && next !== ctx.io.actor('owner').userId, 'distinct successor required');
  const result = await ctx.http(label, 'PUT', groupPath(group) + '/ownership', 'owner',
    {new_owner_id:next}, endpoint);
  ctx.assert(ok(result) && data(result)?.group_id === group && data(result)?.owner_id === next, 'transfer receipt');
}
async function del(ctx, endpoint, group, docId, revision, label, actor = 'owner') {
  return ctx.http(label, 'DELETE', doc(group, docId) + '?revision=' + revision, actor, undefined, endpoint);
}
async function patch(ctx, endpoint, group, docId, revision, label, fields) {
  return ctx.http(label, 'PATCH', doc(group, docId), 'owner', {revision, ...fields}, endpoint);
}
async function get(ctx, endpoint, group, docId, actor, label) {
  return ctx.http(label, 'GET', doc(group, docId), actor, undefined, endpoint);
}

async function crud(ctx) {
  const f = ctx.fixture;
  const {groupId:g, otherDocId, missingDocId, unusedBeforeId} = f;
  ctx.need([g,otherDocId,missingDocId,unusedBeforeId].every(id) && otherDocId !== missingDocId,
    'current-owner, cross-group, unknown and numeric-bound fixtures required');
  for (const actor of ['owner','member','admin','outsider','successor']) ctx.io.actor(actor);
  ctx.need(new Set(['owner','member','admin','outsider','successor'].map(role => ctx.io.actor(role).userId)).size === 5,
    'five distinct authorization actors required');
  const site = ctx.producer;
  const first = await createDoc(ctx, site, g, 'create-text');
  const second = await createDoc(ctx, site, g, 'create-exact-byte-limit', {
    title:'猫'.repeat(85) + 'x', content:'猫'.repeat(21845) + 'x'
  });
  ctx.assert(second.doc_id > first.doc_id, 'successful creates allocate increasing IDs');
  const list = q => ctx.http('list-' + q.replaceAll(/\W/g, '-'), 'GET', docs(g) + '?' + q, 'owner', undefined, site);
  function page(r, expectId) {
    const row = r.json?.data?.[0];
    return ok(r) && noStore(r) && Array.isArray(r.json.data) && r.json.data.length === 1 &&
      row?.doc_id === expectId && row.group_id === g && id(row.revision) &&
      same(Object.keys(row).sort(), ['created_at','doc_id','group_id','revision','title','updated_at']) &&
      r.json.meta && same(Object.keys(r.json.meta).sort(), ['has_next','next_before_id']);
  }
  const a = await list('limit=1');
  ctx.assert(page(a, second.doc_id) && a.json.meta.has_next === true &&
    a.json.meta.next_before_id === second.doc_id, 'first descending metadata page');
  const b = await list('limit=1&before_id=' + a.json.meta.next_before_id);
  ctx.assert(page(b, first.doc_id) &&
    b.json.meta.next_before_id === (b.json.meta.has_next === true ? first.doc_id : null) &&
    typeof b.json.meta.has_next === 'boolean', 'exclusive page bound and metadata only');
  const gap = await list('limit=1&before_id=' + unusedBeforeId);
  ctx.assert(ok(gap) && noStore(gap) && Array.isArray(data(gap)) &&
    data(gap).every(row => row.doc_id < unusedBeforeId), 'valid numeric bound does not probe document existence');
  for (const actor of ['member','admin','outsider',null]) {
    const status = actor === null ? 401 : actor === 'outsider' ? 404 : 403;
    const key = actor ?? 'anonymous';
    const read = await get(ctx, site, g, first.doc_id, actor, 'detail-' + key);
    const listResponse = await ctx.http('list-' + key, 'GET', docs(g), actor, undefined, site);
    ctx.assert(managementError(read, status, itemTemplate) &&
      managementError(listResponse, status, collectionTemplate), 'management read authority');
    if (actor === null) continue;
    const create = await ctx.http('create-' + key, 'POST', docs(g), actor,
      {title:'synthetic denial control',content:marker(ctx, key)}, site);
    const update = await ctx.http('update-' + key, 'PATCH', doc(g, first.doc_id), actor,
      {revision:1,title:'synthetic denial control'}, site);
    const remove = await del(ctx, site, g, first.doc_id, 1, 'remove-' + key, actor);
    ctx.assert(managementError(create, status, collectionTemplate) &&
      managementError(update, status, itemTemplate) && managementError(remove, status, itemTemplate),
    'management write authority');
  }
  for (const [method, body] of [['GET',undefined], ['PATCH',{revision:1,title:'synthetic cross-group control'}],
    ['DELETE',undefined]]) {
    const suffix = method === 'DELETE' ? '?revision=1' : '';
    const outside = await ctx.http('cross-' + method, method, doc(g, otherDocId) + suffix, 'owner', body);
    const absent = await ctx.http('missing-' + method, method, doc(g, missingDocId) + suffix, 'owner', body);
    ctx.assert(managementError(outside,404,itemTemplate) && managementError(absent,404,itemTemplate) &&
      same(outside.json, absent.json), 'cross-group document indistinguishable from missing');
  }

  const invalid = [
    {title:'x',content:'x',extra:1}, {title:null,content:'x'}, {title:'\u3000',content:'x'},
    {title:'x',content:'\uD800'}, {title:'a'.repeat(maxTitle+1),content:'x'},
    {title:'x',content:'猫'.repeat(21846)}, {title:'x',content:''}
  ];
  for (const [i, body] of invalid.entries()) {
    const r = await ctx.http('invalid-create-' + i,'POST',docs(g),'owner',body);
    ctx.assert(managementError(r,400,collectionTemplate), 'invalid text rejected');
  }
  for (const [i, body] of [{revision:1},{revision:'1',title:'x'},{revision:1,title:null},
    {revision:MAX+1,title:'x'},{revision:1,content:'x',unknown:true}].entries()) {
    const r = await ctx.http('invalid-patch-' + i,'PATCH',doc(g,first.doc_id),'owner',body);
    ctx.assert(managementError(r,400,itemTemplate), 'invalid revision or patch rejected');
  }
  ctx.assert(managementError(await del(ctx,site,g,first.doc_id,'01','invalid-delete-revision'),400,itemTemplate),
    'noncanonical delete revision rejected');
  const changed = {title:'  ' + marker(ctx,'updated') + '  '};
  const updated = await patch(ctx,site,g,first.doc_id,1,'valid-patch',changed);
  ctx.assert(document(updated,g,first.doc_id,2,{...changed,content:first.content}), 'exact update and revision');
  const removal = await del(ctx,site,g,second.doc_id,1,'valid-delete');
  ctx.assert(ok(removal) && noStore(removal) && same(data(removal),{doc_id:second.doc_id}),
    'delete receipt');
  ctx.assert(managementError(await get(ctx,site,g,second.doc_id,'owner','read-deleted'),404,itemTemplate),
    'deleted document removed');

  const warmed = await get(ctx,site,g,first.doc_id,'owner','warm-existing-owner');
  ctx.assert(document(warmed,g,first.doc_id,2,changed), 'current owner can warm detail');
  await transfer(ctx,site,g,'crud-transfer');
  const old = await get(ctx,site,g,first.doc_id,'owner','former-owner-warm-read');
  const current = await get(ctx,site,g,first.doc_id,'successor','successor-read');
  ctx.assert(managementError(old,403,itemTemplate) && document(current,g,first.doc_id,2,changed),
    'warm former owner denied and successor sees committed row');
  ctx.record('ownerOnlyStableListAndUniformCrossGroup404',true);
}

async function cas(ctx) {
  const f = ctx.fixture;
  const {casGroup:g, deleteGroup, transferFirstGroup, patchFirstGroup, maxGroup, maxDocId} = f;
  const groups = [g,deleteGroup,transferFirstGroup,patchFirstGroup,maxGroup];
  ctx.need(groups.every(id) && new Set(groups).size === groups.length && id(maxDocId),
    'five disposable CAS, delete, transfer and maximal-revision fixtures required');
  ctx.io.actor('owner');
  ctx.io.actor('successor');
  const created = await createDoc(ctx,ctx.producer,g,'cas-create');
  const baseline = await get(ctx,ctx.consumer,g,created.doc_id,'owner','cas-shared-read');
  ctx.assert(document(baseline,g,created.doc_id,1,{content:created.content}), 'consumer sees producer committed row');
  const fields = [{title:marker(ctx,'producer')},{title:marker(ctx,'consumer')}];
  await Promise.all([ctx.io.owner('owner',ctx.producer),ctx.io.owner('owner',ctx.consumer)]);
  const contenders = await Promise.all([ctx.producer,ctx.consumer].map((site,i) =>
    patch(ctx,site,g,created.doc_id,1,'cas-contender-' + i,fields[i])));
  const winner = contenders.findIndex(r => ok(r));
  ctx.assert(winner >= 0 && document(contenders[winner],g,created.doc_id,2,fields[winner]) &&
    managementError(contenders[1-winner],409,itemTemplate), 'one CAS winner and 409 losing current write');
  const after = await get(ctx,ctx.consumer,g,created.doc_id,'owner','cas-winner-read');
  ctx.assert(document(after,g,created.doc_id,2,fields[winner]), 'winner state crosses stacks');

  const staleDelete = await del(ctx,ctx.consumer,g,created.doc_id,1,'stale-delete');
  ctx.assert(managementError(staleDelete,409,itemTemplate), 'patch precedes stale delete');
  const gone = await createDoc(ctx,ctx.producer,deleteGroup,'delete-first-create');
  const deleted = await del(ctx,ctx.producer,deleteGroup,gone.doc_id,1,'delete-first-delete');
  ctx.assert(ok(deleted) && data(deleted)?.doc_id === gone.doc_id, 'delete first commits');
  const late = await patch(ctx,ctx.consumer,deleteGroup,gone.doc_id,1,'delete-first-late-patch',fields[1]);
  await transfer(ctx,ctx.consumer,deleteGroup,'transfer-after-delete');
  const newOwner = await get(ctx,ctx.producer,deleteGroup,gone.doc_id,'successor','new-owner-after-delete');
  ctx.assert(managementError(late,404,itemTemplate) && managementError(newOwner,404,itemTemplate),
    'post-delete patch and new owner read both missing');

  const move = await createDoc(ctx,ctx.producer,transferFirstGroup,'transfer-first-create');
  await transfer(ctx,ctx.producer,transferFirstGroup,'transfer-first');
  const oldOwner = await patch(ctx,ctx.consumer,transferFirstGroup,move.doc_id,2,'old-owner-stale-patch',fields[1]);
  ctx.assert(managementError(oldOwner,403,itemTemplate), 'former owner rejected before stale version');
  const prep = await createDoc(ctx,ctx.producer,patchFirstGroup,'patch-first-create');
  const update = await patch(ctx,ctx.producer,patchFirstGroup,prep.doc_id,1,'patch-before-transfer',fields[0]);
  ctx.assert(document(update,patchFirstGroup,prep.doc_id,2,fields[0]), 'patch commits before transfer');
  await transfer(ctx,ctx.consumer,patchFirstGroup,'transfer-after-patch');
  const moved = await get(ctx,ctx.producer,patchFirstGroup,prep.doc_id,'successor','read-after-move');
  ctx.assert(document(moved,patchFirstGroup,prep.doc_id,2,fields[0]), 'transfer preserves new revision');

  const max = await get(ctx,ctx.producer,maxGroup,maxDocId,'owner','read-max-revision');
  ctx.assert(document(max,maxGroup,maxDocId,MAX), 'maximal revision visible');
  const maxPatch = await patch(ctx,ctx.consumer,maxGroup,maxDocId,MAX,'patch-max-revision',fields[1]);
  const maxDelete = await del(ctx,ctx.producer,maxGroup,maxDocId,MAX,'delete-max-revision');
  ctx.assert(managementError(maxPatch,409,itemTemplate) && ok(maxDelete) &&
    data(maxDelete)?.doc_id === maxDocId, 'maximal revision patch rejects and matching delete succeeds');
  const fresh = await createDoc(ctx,ctx.producer,maxGroup,'create-after-max-delete');
  ctx.assert(new Set([created.doc_id,gone.doc_id,move.doc_id,prep.doc_id,maxDocId,fresh.doc_id]).size === 6,
    'no reuse among observed document IDs');
  ctx.record('casTransferOrderingMaxRevisionAndDeleteCodes',true);
}

const groupLockHttpKey = 'groupLockWaitUsesSessionBeforeGroupState';
const groupLockControlKey = 'groupLockWaitRevocationAndDissolutionOrdered';
const groupLockAuditKey = 'groupLockRejectedWritesAreZero';
const lockModes = ['revoked','active'];
const lockStep = (mode, action) => 'group-lock-' + mode + '-' + action;

function groupLockOrder(order, mode) {
  const sequence = [order?.held, order?.waiting];
  if (mode === 'revoked') sequence.push(order?.authChanged);
  sequence.push(order?.dissolvedCommitted, order?.waiterResumed);
  if (!sequence.every(Number.isSafeInteger) || typeof order?.activeAtWait !== 'boolean' ||
      typeof order?.activeAtResume !== 'boolean' ||
      (mode === 'active' && order?.authChanged !== null) ||
      ![null,'revoked','rotated'].includes(order?.authChangeKind)) return undefined;
  return sequence[0] >= 0 && sequence.every((event, i) => i === 0 || sequence[i-1] < event) &&
    order.activeAtWait && order.activeAtResume === (mode === 'active') &&
    (order.authChangeKind === null) === (mode === 'active');
}

async function groupLockWait(ctx) {
  const f = ctx.fixture;
  const controls = lockModes.map(mode => f.groupLock?.[mode]);
  const existingGroups = [f.casGroup,f.deleteGroup,f.transferFirstGroup,f.patchFirstGroup,f.maxGroup];
  ctx.need(controls.every(row => row && [row.groupId,row.docId,row.revision].every(id) &&
    typeof row.actor === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(row.actor)) &&
    new Set([...existingGroups, ...controls.map(row => row.groupId)]).size === existingGroups.length + 2 &&
    controls[0].docId !== controls[1].docId, 'two separate group-lock document fixtures required');
  const identities = [...controls.map(row => row.actor), 'owner', 'successor'].map(actor => ctx.io.actor(actor));
  ctx.need(new Set(identities.map(actor => actor.userId)).size === identities.length &&
    new Set(identities.map(actor => actor.token)).size === identities.length, 'isolated lock-control identities required');
  const site = ctx.consumer;
  for (const [index, mode] of lockModes.entries()) {
    const row = controls[index];
    const baseline = await get(ctx,site,row.groupId,row.docId,row.actor,lockStep(mode,'baseline'));
    ctx.need(document(baseline,row.groupId,row.docId,row.revision), 'live owner and revision required before lock control');
  }
  let completed = 0;
  for (const [index, mode] of lockModes.entries()) {
    const {groupId,docId,revision,actor} = controls[index];
    const step = lockStep(mode,'write');
    const input = {mode,groupId,docId,revision,userId:identities[index].userId,
      instanceReceipt:site.instanceReceipt,requestId:randomUUID(),step:'b23-' + ctx.request.trial + '-' + step};
    try {
      const arm = await ctx.control(lockStep(mode,'arm'),input);
      ctx.need(arm.requestId === input.requestId,'lock arm receipt did not bind the queued request');
      const [http, finish] = await Promise.allSettled([
        ctx.http(step,'PATCH',doc(groupId,docId),actor,{revision,title:marker(ctx,step)},site,{requestId:input.requestId}),
        ctx.control(lockStep(mode,'finish'),{...input,armReceipt:arm.receipt})
      ]);
      ctx.need(finish.status === 'fulfilled' && finish.value.requestId === input.requestId &&
        groupLockOrder(finish.value.order, mode) === true, 'confirmed group-lock and session order required');
      ctx.need(http.status === 'fulfilled' && http.value.id === input.requestId,'queued HTTP response unavailable');
      if (!managementError(http.value,mode === 'revoked' ? 401 : 404,itemTemplate)) {
        ctx.record(groupLockHttpKey,false);
      }
      completed++;
    } catch {
      ctx.details[lockStep(mode,'incomplete')] = true;
      // The controller can retain an Oracle row lock after a failed phase.
      // Release the entire trial before any further destructive fixture step.
      break;
    }
  }
  if (completed === lockModes.length && ctx.values[groupLockHttpKey] !== false) {
    ctx.record(groupLockHttpKey,true);
  }
}

function version(row) {
  const hash = createHash('sha256');
  for (const item of ['neko-group-knowledge-doc-v1',row.group_id,row.doc_id,row.revision,row.title,row.content]) {
    const bytes = Buffer.from(String(item),'utf8');
    const size = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length);
    hash.update(size).update(bytes);
  }
  return hash.digest('hex');
}
function citationFor(citation, row) {
  return citation?.kind === docKind && same(Object.keys(citation).sort(), ['doc_id','group_id','kind','revision','version']) &&
    citation.group_id === row.group_id && citation.doc_id === row.doc_id && citation.revision === row.revision &&
    hex.test(citation.version) && citation.version === version(row);
}
function docCites(citations) {
  return citations.filter(citation => citation?.kind === docKind);
}
function beforeModel(ctx, question) {
  ctx.need(typeof question === 'string' && /^B23DOC[- A-Za-z0-9]{6,160}$/.test(question),
    'synthetic model question required');
}
async function ask(ctx, site, actor, scope, group, label, question,
  {canDeny = false, documents = scope === 'group', searchPhrase = question} = {}) {
  beforeModel(ctx,question);
  const created = await ctx.http(label+'-conversation','POST',conv,actor,{purpose:'knowledge',knowledge_scope:scope,
    ...(scope === 'group' ? {group_id:group} : {})},site);
  if (canDeny && [403,404].some(n => errorCode(created,n))) return {citations:[], denied:true};
  ctx.assert(ok(created) && uuid.test(data(created)?.conversation_id) &&
    (data(created).knowledge_scope ?? 'public') === scope && (scope !== 'group' || data(created).group_id === group),
  'knowledge conversation scope receipt');
  const conversationId = data(created).conversation_id;
  const path = conv + '/' + conversationId;
  const appended = await ctx.http(label+'-question','POST',path+'/messages',actor,{content:question},site);
  if (canDeny && [403,404].some(n => errorCode(appended,n))) return {citations:[], denied:true};
  const sequence = data(appended)?.sequence_no;
  ctx.assert(ok(appended) && Number.isSafeInteger(sequence) && sequence > 0 &&
    data(appended).conversation_id === conversationId, 'knowledge question receipt');
  const result = await ctx.http(label+'-generate','POST',path+'/knowledge-generate',actor,
    {search_phrase:searchPhrase, expected_sequence:sequence},site,{documents});
  if (canDeny && [403,404].some(n => errorCode(result,n))) return {citations:[], denied:true};
  ctx.assert(ok(result), 'existing knowledge generation succeeds');
  const receipt = data(result);
  if (receipt?.status === 'insufficient_evidence' && receipt.message === null) return {path,citations:[]};
  const written = receipt?.message;
  ctx.assert(receipt?.status === 'generated' && written?.conversation_id === conversationId &&
    written.role === 'assistant' && written.sequence_no === sequence + 1 && uuid.test(written.message_id),
  'generated assistant write receipt');
  const read = await ctx.http(label+'-readback','GET',path+'/messages?after_sequence='+sequence+'&limit=50',
    actor,undefined,site,{documents});
  ctx.assert(ok(read) && Array.isArray(data(read)), 'generated assistant history page');
  const answers = data(read).filter(item => item?.message_id === written.message_id);
  const answer = answers[0];
  ctx.assert(answers.length === 1 && answer.conversation_id === conversationId && answer.role === 'assistant' &&
    answer.sequence_no === written.sequence_no && typeof answer.content === 'string' && !!answer.content &&
    Array.isArray(answer.citations) && answer.citations.length > 0, 'generated assistant restored from matching history receipt');
  return {path,id:answer.message_id,sequence:answer.sequence_no,content:answer.content,citations:answer.citations,documents};
}
async function history(ctx, site, actor, prior, label, visible,
  {canDeny = false, documents = prior.documents, requirePlaceholder = false} = {}) {
  ctx.assert(prior.id && prior.path, 'answer needed before history comparison');
  const r = await ctx.http(label,'GET',prior.path+'/messages?after_sequence=0&limit=50',actor,undefined,site,{documents});
  if (!visible && canDeny && [403,404].some(n => errorCode(r,n))) return;
  ctx.assert(ok(r) && Array.isArray(data(r)), 'existing knowledge history receipt');
  const matches = data(r).filter(item => item?.message_id === prior.id);
  ctx.assert(matches.length <= 1,'history message identity is unique');
  const row = matches[0];
  if (row) ctx.assert(row.sequence_no === prior.sequence && row.role === 'assistant', 'history message retains its sequence');
  if (visible) ctx.assert(row && row.content === prior.content && same(row.citations,prior.citations), 'active history retains citations');
  else ctx.assert((!row && !requirePlaceholder) || (row?.content === '资料已变更，历史回答不可用。' &&
    (row.citations == null || (Array.isArray(row.citations) && row.citations.length === 0))),
  'inaccessible history hides answer and reference');
}

function origin(value) {
  try {
    const url = new URL(value);
    return ['http:','https:'].includes(url.protocol) && url.origin === value;
  } catch { return false; }
}

function headerList(response, name) {
  return String(response.headers[name] ?? '').toLowerCase().split(',').map(value=>value.trim());
}

async function goPreflight(ctx, site, path) {
  const cors = ctx.fixture.cors;
  ctx.need(cors?.instanceReceipt === site.instanceReceipt && origin(cors.allowedOrigin) && origin(cors.deniedOrigin) &&
    cors.allowedOrigin !== cors.deniedOrigin && cors.historyCapability === documentCapability &&
    ['same-group-oracle','same-group-index'].includes(cors.retrievalMode), 'fixed Go CORS configuration unavailable');
  const result = {};
  ctx.details.goCors = result;
  const probe = async (step, requestPath, requestOrigin, method, permitted) => {
    const requested = ['authorization',documentHeader,...(method === 'POST' ? ['content-type'] : [])];
    const r = await ctx.http(step,'OPTIONS',requestPath,null,undefined,site,
      {preflight:{origin:requestOrigin,method,headers:requested.join(', ')}});
    const allowHeaders = headerList(r,'access-control-allow-headers');
    const reflected = r.headers['access-control-allow-origin'] === requestOrigin;
    const credentials = r.headers['access-control-allow-credentials'] === 'true';
    const methodAllowed = headerList(r,'access-control-allow-methods').includes(method.toLowerCase());
    const headersAllowed = requested.every(name => allowHeaders.includes(name));
    const noGrant = ['access-control-allow-origin','access-control-allow-headers','access-control-allow-credentials']
      .every(header => !r.headers[header]);
    result[step] = {requestId:r.id,status:r.status,reflected,credentials,methodAllowed,headersAllowed,noGrant};
    return permitted ? r.status === 204 && reflected && credentials && methodAllowed && headersAllowed
      : errorCode(r,403) && noGrant;
  };
  const checks = [];
  for (const [step, route, method, wrong] of [
    ['history',path+'/messages','GET','POST'], ['generate',path+'/knowledge-generate','POST','GET']
  ]) {
    checks.push(await probe('cors-'+step+'-allow',route,cors.allowedOrigin,method,true));
    checks.push(await probe('cors-'+step+'-wrong-origin',route,cors.deniedOrigin,method,false));
    checks.push(await probe('cors-'+step+'-wrong-method',route,cors.allowedOrigin,wrong,false));
  }
  checks.push(await probe('cors-ordinary-route','/api/v2/users/me',cors.allowedOrigin,'GET',false));
  ctx.assert(checks.every(Boolean),'Go CORS admits the knowledge capability only for enabled routes and methods');
}
function selected(ctx, result, row, label) {
  const seen = docCites(result.citations);
  ctx.assert(seen.length === 1 && citationFor(seen[0],row), label);
}
function noDoc(ctx, result, forbiddenText, label) {
  const output = result.content ?? '';
  ctx.assert(!docCites(result.citations).length && !forbiddenText.some(text => output.includes(text)), label);
}

function legacyControl(ctx, answer, postId, groupId) {
  ctx.assert(answer.citations.some(c => c?.kind === 'group_post' &&
    c.post_id === postId && c.group_id === groupId && hex.test(c.version)),
  'old capability still serves its approved group-post citation');
}

async function scope(ctx) {
  const f = ctx.fixture;
  ctx.need([f.groupId,f.otherGroupId,f.termId,f.legacyGroupPostId].every(id) && f.termId <= publicTermsPhrases.length &&
    f.groupId !== f.otherGroupId,
    'two scoped groups and published terms fixture required');
  for (const actor of ['owner','member','departed','otherMember']) ctx.io.actor(actor);
  const site = ctx.producer;
  const legacy = ctx.endpoint(f.legacy,ctx.roles[0]);
  ctx.need(legacy.alias !== site.alias, 'independent old-capability endpoint required');
  const question = marker(ctx,'scope');
  const termsQuery = publicTermsPhrases[f.termId-1];
  const row = await createDoc(ctx,site,f.groupId,'scope-create',{title:question,content:question + ' primary'});
  const otherRow = await createDoc(ctx,site,f.otherGroupId,'scope-create-other',
    {title:question,content:question + ' foreign'});
  await ctx.control('scope-index-and-model-ready',{groupId:f.groupId,otherGroupId:f.otherGroupId,
    docId:row.doc_id, otherDocId:otherRow.doc_id, revision:row.revision, otherRevision:otherRow.revision,
    version:version(row), otherVersion:version(otherRow), query:question,termId:f.termId,termsQuery,
    legacyGroupPostId:f.legacyGroupPostId, candidate:site.instanceReceipt, legacy:legacy.instanceReceipt});
  const positive = await ask(ctx,site,'member','group',f.groupId,'same-group',question);
  selected(ctx,positive,row,'same-group current member resolves exact document kind and version');
  await history(ctx,site,'member',positive,'active-member-history',true);
  await history(ctx,site,'member',positive,'no-capability-document-history',false,
    {documents:false,requirePlaceholder:true});
  const terms = await ask(ctx,site,'member','public',null,'public-terms',marker(ctx,'terms'),{searchPhrase:termsQuery});
  noDoc(ctx,terms,[row.content,otherRow.content],'platform terms stay distinct from documents');
  ctx.assert(terms.citations.some(c => c?.kind === 'terms' && c.id === f.termId && hex.test(c.version) &&
    same(Object.keys(c).sort(),['id','kind','version'])), 'published terms use distinct citation label');
  const otherGroupAnswer = await ask(ctx,site,'otherMember','group',f.otherGroupId,'scope-other-group',question);
  selected(ctx,otherGroupAnswer,otherRow,'other-group answer may cite only its own document');
  ctx.assert(!(otherGroupAnswer.content ?? '').includes(row.content), 'other-group answer hides the primary group full text');
  for (const [endpoint,actor,filter,group,label,canDeny] of [
    [site,'member','public',null,'scope-public',false],
    [site,'member','personal',null,'scope-personal',false],
    [site,'departed','group',f.groupId,'scope-departed',true],
    [legacy,'member','group',f.groupId,'scope-old-capability',false]
  ]) {
    const answer = await ask(ctx,endpoint,actor,filter,group,label,question,
      {canDeny,documents:filter === 'group' && endpoint !== legacy});
    noDoc(ctx,answer,[row.content,otherRow.content],label+' may not cite or return group full text');
    if (endpoint === legacy) {
      legacyControl(ctx,answer,f.legacyGroupPostId,f.groupId);
      await history(ctx,legacy,actor,answer,'legacy-scope-history',true);
    }
  }
  const browse = await get(ctx,site,f.groupId,row.doc_id,'member','member-browse');
  const list = await ctx.http('member-list','GET',docs(f.groupId),'member');
  ctx.assert(managementError(browse,403,itemTemplate) && managementError(list,403,collectionTemplate),
    'member uses Q&A without owner management browse');
  const outsider = await get(ctx,site,f.groupId,row.doc_id,'otherMember','other-group-cannot-browse');
  ctx.assert(managementError(outsider,404,itemTemplate), 'another group member cannot browse private document');
  if (site.backend === 'go') await goPreflight(ctx,site,positive.path);
  ctx.record('sameGroupQaOnlyWithDistinctCitationsAndNoMemberFullText',true);
}

async function stale(ctx) {
  const f = ctx.fixture;
  ctx.need([f.groupId,f.otherGroupId,f.legacyGroupPostId].every(id) && f.groupId !== f.otherGroupId,
    'isolated stale and foreign group fixtures required');
  for (const role of ['owner','member','revokingMember','otherMember']) ctx.io.actor(role);
  ctx.need(new Set(['owner','member','revokingMember','otherMember'].map(role => ctx.io.actor(role).userId)).size === 4,
    'four distinct stale-index actors required');
  const {producer:p,consumer:c} = ctx;
  const legacy = ctx.endpoint(f.legacy,ctx.roles[1]);
  ctx.need(legacy.alias !== c.alias, 'independently deployed old index capability required');
  const question = marker(ctx,'stale');
  const a = await createDoc(ctx,p,f.groupId,'state-a',{title:question,content:question+' A'});
  const identity = {groupId:f.groupId, otherGroupId:f.otherGroupId, docId:a.doc_id, query:question};
  await ctx.control('initial-index-and-model-ready',{...identity, revision:1, version:version(a)});
  const retained = await ask(ctx,c,'revokingMember','group',f.groupId,'retained-before-edit',question);
  selected(ctx,retained,a,'baseline real indexed source');
  await history(ctx,c,'revokingMember',retained,'warm-dependency-history',true);
  await ctx.control('hold-index-at-a',{...identity, revision:1, version:version(a)});
  const bText = {content:question+' B'};
  const patched = await patch(ctx,p,f.groupId,a.doc_id,1,'patch-a-to-b',bText);
  ctx.assert(document(patched,f.groupId,a.doc_id,2,bText), 'Oracle save receipt while index is held');
  const b = data(patched);
  await ctx.control('confirm-a-index-after-b-commit',{...identity, currentRevision:2, heldVersion:version(a)});
  const afterB = await ask(ctx,c,'member','group',f.groupId,'ask-stale-a',question);
  ctx.assert(docCites(afterB.citations).every(citation => citationFor(citation,b)) &&
    !(afterB.content ?? '').includes(a.content), 'stale A cannot hydrate after B commit');
  await history(ctx,c,'revokingMember',retained,'old-history-after-b',false);
  const aText = {title:a.title,content:a.content};
  const restored = await patch(ctx,c,f.groupId,a.doc_id,2,'patch-b-to-a',aText);
  ctx.assert(document(restored,f.groupId,a.doc_id,3,aText) && version(data(restored)) !== version(a),
    'A-to-B-to-A retains different version despite same bytes');
  const aNew = data(restored);
  await ctx.control('wrong-group-and-old-capability',{...identity, oldVersion:version(a),
    revision:3, legacyGroupPostId:f.legacyGroupPostId, legacy:legacy.instanceReceipt});
  const wrong = await ask(ctx,c,'otherMember','group',f.otherGroupId,'same-doc-id-wrong-group',question);
  noDoc(ctx,wrong,[a.content,b.content],'wrong-group candidate rejected');
  const old = await ask(ctx,legacy,'member','group',f.groupId,'legacy-pre-rank',question,{documents:false});
  noDoc(ctx,old,[a.content,b.content],'old capability document absent from answer');
  legacyControl(ctx,old,f.legacyGroupPostId,f.groupId);
  await history(ctx,legacy,'member',old,'legacy-history-without-new-kind',true);
  await history(ctx,c,'revokingMember',retained,'old-history-after-aba',false);
  await ctx.control('index-unavailable',{...identity, revision:3});
  const fallback = await ask(ctx,c,'member','group',f.groupId,'index-down-valid-fallback',question);
  selected(ctx,fallback,aNew,'unavailable index falls back to current same-group document');
  const foreign = await ask(ctx,c,'otherMember','group',f.otherGroupId,'index-down-foreign',question);
  noDoc(ctx,foreign,[a.content,b.content],'index-down fallback stays within group');

  const revoke = await ctx.http('member-revoke','DELETE',groupPath(f.groupId) + '/members/' +
    ctx.io.actor('revokingMember').userId,'owner',undefined,p);
  ctx.assert(ok(revoke), 'existing group membership revoke committed');
  await ctx.control('confirm-revoke-before-read',{...identity, revision:3});
  await history(ctx,c,'revokingMember',retained,'revoked-existing-history',false,{canDeny:true});
  const revoked = await ask(ctx,c,'revokingMember','group',f.groupId,'revoked-fallback',question,{canDeny:true});
  noDoc(ctx,revoked,[a.content,b.content],'revoked member cannot receive fallback data');
  const removed = await del(ctx,p,f.groupId,a.doc_id,3,'remove-while-delayed');
  ctx.assert(ok(removed) && data(removed)?.doc_id === a.doc_id,'delete save receipt separate from index');
  await ctx.control('delay-index-removal',{...identity, version:version(aNew)});
  const afterRemoval = await ask(ctx,c,'member','group',f.groupId,'deleted-candidate',question);
  noDoc(ctx,afterRemoval,[a.content,b.content],'deleted stale candidate cannot hydrate');
  await history(ctx,c,'member',fallback,'fallback-history-after-delete',false);
  ctx.record('scopedFallbackHistoryAndSaveReceiptSeparate',true);
}

export const cases = new Map([
  ['knowledge-doc-owner-crud',{arity:1,run:crud,httpKey:'ownerOnlyStableListAndUniformCrossGroup404'}],
  ['knowledge-doc-transfer-and-cas',{arity:2,run:cas,httpKey:'casTransferOrderingMaxRevisionAndDeleteCodes',
    additional:{run:groupLockWait,httpKey:groupLockHttpKey}}],
  ['knowledge-doc-search-scope-and-label',{arity:1,run:scope,httpKey:'sameGroupQaOnlyWithDistinctCitationsAndNoMemberFullText'}],
  ['knowledge-doc-index-stale-and-fallback',{arity:2,run:stale,httpKey:'scopedFallbackHistoryAndSaveReceiptSeparate'}]
]);

const indexWitness = new Map([
  ['approvedEmbeddingAndPublicationMatchGroupAndRevision',{
    phases:['scope-index-and-model-ready'],
    observed:['approvedServerEmbeddingObserved','bothPublicationsMatchOracleGroupDocumentRevisionAndVersion']
  }],
  ['groupAndCapabilityScopeBeforeRanking',{
    phases:['scope-index-and-model-ready'],
    observed:['clientQueriesReachedRealIndex','clientGroupAndCapabilityMatchedBeforeRanking']
  }],
  ['indexedCandidatesHydrateAgainstCurrentOracle',{
    phases:['scope-index-and-model-ready'],
    observed:['clientCandidatesCorrelatedToOracleHydration','hydratedCurrentGroupDocumentRevisionAndMembership']
  }],
  ['noIndexFallbackUsesCurrentExactGroup',{
    phases:['index-unavailable','confirm-revoke-before-read'],
    required:['realClientIndexUnavailableDuringFallback'],
    observed:['oracleFallbackReadCurrentDocumentAndMembership','fallbackStayedWithinExactGroup',
      'revokedFallbackAndOldHistoryExcluded']
  }]
]);

export function qualifiedWitnessValue(key, value, facts, details, audit) {
  if (key === 'warmSideServerAndOracleCachesBypassed' || key === 'currentOwnerAndGroupCheckedOnEveryRead') {
    if (facts?.singleBackendConfirmed !== true || facts?.redisCacheEnabled !== true ||
        facts?.cacheableControlConfirmedHit !== true || facts?.previousOwnerReadBeforeTransfer !== true ||
        facts?.transferCommittedBeforeReadback !== true) return undefined;
    const observations = [facts.formerOwnerReadCheckedOracle, facts.successorReadCheckedOracle];
    if (key === 'warmSideServerAndOracleCachesBypassed') {
      observations.push(facts.serverResponseCacheBypassed, facts.oracleQueryCacheBypassed);
    }
    if (typeof value !== 'boolean' || !observations.every(result => typeof result === 'boolean')) return undefined;
    return value && observations.every(Boolean);
  }
  if (key === groupLockControlKey || key === groupLockAuditKey) {
    if (typeof value !== 'boolean') return undefined;
    const observations = lockModes.map(mode => {
      const item = facts?.[mode];
      const write = audit.find(entry => entry.step === lockStep(mode,'write'));
      if (!write || !item || item.requestId !== write.requestId ||
          !Object.hasOwn(details,lockStep(mode,'arm')) || item.armReceipt !== details[lockStep(mode,'arm')] ||
          !Object.hasOwn(details,lockStep(mode,'finish')) || item.finishReceipt !== details[lockStep(mode,'finish')]) {
        return undefined;
      }
      if (key === groupLockControlKey) return groupLockOrder(item.order,mode);
      if (item.documentDmlWindowComplete !== true || !Number.isSafeInteger(item.documentDmlCount) ||
          item.documentDmlCount < 0) return undefined;
      return item.documentDmlCount === 0;
    });
    if (observations.some(result => result === undefined)) return undefined;
    return value && observations.every(Boolean);
  }
  const indexCheck = indexWitness.get(key);
  if (indexCheck) {
    if (typeof value !== 'boolean' || !indexCheck.phases.every(phase =>
      Object.hasOwn(details,phase) && facts?.phaseReceipts?.[phase] === details[phase]) ||
      !(indexCheck.required ?? []).every(fact => facts?.[fact] === true)) return undefined;
    const observations = indexCheck.observed.map(fact => facts?.[fact]);
    if (!observations.every(result => typeof result === 'boolean')) return undefined;
    return value && observations.every(Boolean);
  }
  return value;
}

// A collector must bind every completed operation in each named family.
// Prefixes denote sets, such as all malformed creates in this trial.
export const witnessSteps = {
  currentOwnerAndGroupCheckedOnEveryRead:['list-limit-','detail-','cross-GET','missing-GET','read-deleted',
    'warm-existing-owner','crud-transfer','former-owner-warm-read','successor-read'],
  invalidWriteHasNoBusinessDml:['invalid-create-','invalid-patch-','invalid-delete-revision'],
  warmSideServerAndOracleCachesBypassed:['list-limit-','warm-existing-owner','crud-transfer','former-owner-warm-read','successor-read'],
  committedStateLockOrderVersionsAndNoIdReuse:['cas-contender-','cas-winner-read','stale-delete','delete-first-',
    'transfer-after-delete','new-owner-after-delete','transfer-first','old-owner-stale-patch','patch-before-transfer',
    'transfer-after-patch','read-after-move','patch-max-revision','delete-max-revision','create-after-max-delete'],
  bothTransferAndPatchDeleteCommitOrders:['cas-contender-','stale-delete','delete-first-delete','delete-first-late-patch',
    'transfer-first','old-owner-stale-patch','patch-before-transfer','transfer-after-patch'],
  [groupLockControlKey]:lockModes.flatMap(mode => [lockStep(mode,'baseline'),lockStep(mode,'write')]),
  [groupLockAuditKey]:lockModes.flatMap(mode => [lockStep(mode,'baseline'),lockStep(mode,'write')]),
  approvedEmbeddingAndPublicationMatchGroupAndRevision:['scope-create','scope-create-other',
    'same-group-generate','scope-other-group-generate'],
  groupAndCapabilityScopeBeforeRanking:['same-group-generate','scope-other-group-generate','scope-public-generate',
    'scope-personal-generate','scope-old-capability-generate'],
  indexedCandidatesHydrateAgainstCurrentOracle:['same-group-generate','scope-other-group-generate',
    'active-member-history','member-browse','other-group-cannot-browse'],
  liveMembershipIdentityAndScope:['same-group-generate','active-member-history','scope-other-group-generate',
    'scope-departed-conversation','member-browse','other-group-cannot-browse'],
  onlyApprovedSameGroupSelectedText:['same-group-generate','scope-other-group-generate','scope-public-generate',
    'public-terms-generate','scope-personal-generate','scope-departed-conversation','scope-old-capability-generate'],
  staleDeletedWrongGroupAndAbaRejected:['patch-a-to-b','ask-stale-a-generate','old-history-after-b','patch-b-to-a',
    'same-doc-id-wrong-group-generate','old-history-after-aba','member-revoke','revoked-existing-history',
    'remove-while-delayed','deleted-candidate-generate','fallback-history-after-delete'],
  noIndexFallbackUsesCurrentExactGroup:['patch-b-to-a','index-down-valid-fallback-generate',
    'index-down-foreign-generate','member-revoke','revoked-existing-history','revoked-fallback-conversation'],
  controlledLagFaultAndLegacyPreRankFilter:['ask-stale-a-generate','legacy-pre-rank-generate',
    'index-down-valid-fallback-generate','index-down-foreign-generate','deleted-candidate-generate'],
  crossStackEditRevokeAndDelayedIndexOrder:['patch-a-to-b','ask-stale-a-generate','patch-b-to-a','member-revoke',
    'revoked-existing-history','remove-while-delayed','deleted-candidate-generate']
};
