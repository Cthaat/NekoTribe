import { createHash } from 'node:crypto';
import { documentId, documentKind, documentVersion } from '../knowledge-index/group-doc-contract.mjs';

export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const phases = ['initial','updated','deleted'];
export const retiredAt = { initial:[], updated:['D01@1','D04@1','D15@1'], deleted:['D01@2'] };
export const roles = ['lab','club','member','outsider'];
export class StudyError extends Error {}
export function check(ok, reason) {
  if (!ok) throw new StudyError(reason);
}

export function validateConfig(config) {
  const { groups, mode, model, prompt, profile, commit, port } = config;
  check(documentId(groups?.lab) && documentId(groups?.club) && groups.lab !== groups.club, 'groups');
  check(Number.isInteger(port) && port > 0 && port <= 65535, 'loopback port');
  check(['lexical','index','outage'].includes(mode), 'mode');
  check([model,prompt,profile].every(x => typeof x === 'string' && /^[A-Za-z0-9._-]{1,96}$/.test(x)), 'profile');
  if (Object.hasOwn(config,'labels')) {
    check(typeof config.labels === 'string' && /^[a-f0-9]{64}$/.test(config.labels),'label digest');
  }
  check(typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit), 'commit');
}

// Derive keys from the actual owner API, never from answer labels or returned citations.
export async function snapshot(call, groups, corpus, phase, prior = {}) {
  check(phases.includes(phase), 'phase');
  const current = new Map();
  for (const doc of corpus) {
    if ((phase === 'initial' && doc.revision > 1) || (phase === 'deleted' && doc.id === 'D01')) continue;
    if ((current.get(doc.id)?.revision ?? 0) < doc.revision) current.set(doc.id,doc);
  }
  const ids = {};
  for (const group of ['lab','club']) {
    const prefix = '/groups/' + groups[group] + '/knowledge-docs';
    const { data, meta } = await call(group,prefix + '?limit=50');
    const expected = [...current.values()].filter(x => x.group === group);
    check(Array.isArray(data) && data.length === expected.length && meta?.has_next === false, 'document inventory');
    for (const item of data) {
      const doc = expected.find(x => x.title === item.title);
      check(doc && !Object.hasOwn(ids,doc.id) && documentId(item.doc_id) &&
        item.group_id === groups[group] && item.revision === doc.revision, 'document metadata');
      const { data:full } = await call(group,prefix + '/' + item.doc_id);
      check(full?.content === doc.content && full.title === doc.title && full.revision === doc.revision &&
        full.group_id === item.group_id && full.doc_id === item.doc_id, 'document body');
      if (phase !== 'initial' || Object.keys(prior).length) {
        check(prior[doc.id] === item.doc_id, 'document identity changed');
      }
      ids[doc.id] = item.doc_id;
    }
  }
  check(new Set(Object.values(ids)).size === current.size, 'duplicate document id');
  return Object.fromEntries(Object.entries(ids).sort(([a],[b]) => a.localeCompare(b)));
}

export function referenceMapper(corpus, groups, ids, permitted) {
  const exact = new Map();
  for (const doc of corpus) {
    const group = groups[doc.group], id = ids[doc.id];
    if (!documentId(id)) continue;
    const version = documentVersion(group,id,doc.revision,doc.title,doc.content);
    exact.set(hash([group,id,doc.revision,version]), doc.id + '@' + doc.revision);
  }
  return (refs, stage) => {
    check(Array.isArray(refs) && refs.length <= 20, 'invalid ' + stage);
    const mapped = refs.map(ref => {
      const key = ref && ref.kind === documentKind && Object.keys(ref).length === 5 &&
        exact.get(hash([ref.group_id,ref.doc_id,ref.revision,ref.version]));
      check(key && permitted.has(key), 'unmapped or unauthorized ' + stage);
      return key;
    });
    check(new Set(mapped).size === mapped.length, 'duplicate ' + stage);
    return mapped;
  };
}

export function observations(trace, { mode, group, viewer, map, answer, elapsedMs }) {
  check(trace?.viewerId === viewer && trace.groupId === group && /^[a-f0-9]{64}$/.test(trace.configuration),
    'actor or configuration');
  const { retrievalMs, path } = trace;
  check(Number.isFinite(retrievalMs) && retrievalMs >= 0 && retrievalMs <= elapsedMs, 'retrieval timing');
  const valid = { lexical:['disabled'], index:['hit','empty','stale'], outage:['unavailable'] };
  check(valid[mode]?.includes(path), 'unconfirmed index condition');
  const candidates = map(trace.candidates,'candidates');
  const model = map(trace.evidence,'model');
  check(model.every(x => candidates.includes(x)) && (model.length > 0) === answer, 'model evidence');
  check(path !== 'hit' || candidates.length > 0, 'missing ranked hit');
  return { candidates, model, retrievalMs, path, configuration:trace.configuration,
    fallback:path === 'unavailable', fallbackReason:path === 'unavailable' ? 'index-unavailable' : null };
}

const uuid = value => typeof value === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
function receipt(row, id, role, sequence) {
  check(row?.conversation_id === id && uuid(row.message_id) && row.role === role &&
    row.sequence_no === sequence, 'message receipt');
}

// A later phase must suppress every answer that used a retired source, even if uncited.
export async function recheckHistory(call, sample, row, map, active, {visibleOnly=false} = {}) {
  const cid = row.conversation;
  check(uuid(cid) && row.outcome === 'answer','prior conversation');
  const { data } = await call(sample.actor,'/ai/conversations/'+cid+'/messages?after_sequence=0&limit=50');
  check(Array.isArray(data) && data.length === 2,'prior history length');
  const [question,answer] = data;
  receipt(question,cid,'user',1);
  receipt(answer,cid,'assistant',2);
  check(question.content === sample.question && hash([question.message_id,answer.message_id]) === row.receiptDigest,
    'prior message identity');
  const retired = (visibleOnly ? row.history : row.model).filter(ref => !active.has(ref));
  if (visibleOnly && !retired.length && answer.content === '资料已变更，历史回答不可用。') {
    check(answer.citations == null || (Array.isArray(answer.citations) && !answer.citations.length),'placeholder citations');
    return {id:row.id, retired, status:'hidden-unverified'};
  }
  if (retired.length) {
    check(answer.content === '资料已变更，历史回答不可用。' &&
      (answer.citations == null || (Array.isArray(answer.citations) && !answer.citations.length)),
    'retired evidence still visible');
  } else {
    check(hash(answer.content) === row.answerDigest && hash(map(answer.citations,'recheck')) === hash(row.history),
      'unchanged evidence lost');
  }
  return {id:row.id, retired, status:retired.length ? 'hidden' : 'retained'};
}

// Requests are confined to a new single-turn conversation. Both reads go through the normal API.
export async function trial({ call, traceFor, sample, group, viewer, mode, map }) {
  return httpTrial({call,sample,group,map}, async (cid,answer,elapsedMs,refs) => {
    const trace = observations(await traceFor(cid), {mode,group,viewer,map,answer,elapsedMs});
    check(refs.every(x => trace.model.includes(x)), 'citation outside model evidence');
    return trace;
  });
}

// Black-box callers have no access to internal candidates, model inputs or timings.
export async function httpTrial({call,sample,group,map}, inspect) {
  const { actor, question, id } = sample;
  const path = '/ai/conversations';
  const started = performance.now();
  const created = await call(actor,path,{purpose:'knowledge',knowledge_scope:'group',group_id:group});
  if (created.denied) {
    check(sample.expected === 'deny', 'unexpected membership denial');
    return { id, outcome:'deny', elapsedMs:performance.now()-started, retrievalMs:null,
      candidates:[], model:[], delivery:[], history:[], citations:[], fallback:false, path:'denied' };
  }
  check(sample.expected !== 'deny', 'non-member created conversation');
  const conversation = created.data;
  const cid = conversation?.conversation_id;
  check(uuid(cid) && conversation.purpose === 'knowledge' && conversation.knowledge_scope === 'group' &&
    conversation.group_id === group, 'conversation scope');
  const base = path + '/' + cid;
  const { data:user } = await call(actor,base + '/messages',{content:question});
  receipt(user,cid,'user',1);
  const { data:result } = await call(actor,base + '/knowledge-generate',{expected_sequence:1,search_phrase:question});
  const answer = result?.status === 'generated';
  if (answer) receipt(result.message,cid,'assistant',2);
  else check(result?.status === 'insufficient_evidence' && result.message === null, 'generation result');

  async function read(stage) {
    const { data:rows } = await call(actor,base + '/messages?after_sequence=0&limit=50');
    check(Array.isArray(rows) && rows.length === (answer ? 2 : 1), 'history length');
    receipt(rows[0],cid,'user',1);
    check(rows[0].content === question && rows[0].message_id === user.message_id, 'question mismatch');
    if (!answer) return { refs:[], digest:null };
    const row = rows[1];
    receipt(row,cid,'assistant',2);
    check(row.message_id === result.message.message_id && row.message_id !== user.message_id &&
      typeof row.content === 'string' && row.content.trim(), 'missing answer');
    const refs = map(row.citations,stage);
    check(refs.length > 0,'empty citation set');
    return { refs, digest:hash(row.content) };
  }
  const first = await read('delivery');
  const elapsedMs = performance.now()-started;
  const trace = inspect ? await inspect(cid,answer,elapsedMs,first.refs) : {};
  const again = await read('history');
  check(hash(first) === hash(again), 'history changed');
  return { id, conversation:cid, receiptDigest:hash([user.message_id,result.message?.message_id]),
    answerDigest:first.digest, outcome:answer ? 'answer' : 'refuse', elapsedMs,
    ...trace, delivery:first.refs, history:again.refs,
    citations:first.refs.map(ref => ({ref,supported:null})), pointsCorrect:null };
}
