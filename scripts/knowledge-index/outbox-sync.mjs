// Explicit commands only: --once | --daemon | rebuild --group ID | replay-dead --event-id ID
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { chunkOverlap, chunkSize, embeddingBatch, verificationText } from './config.mjs';
import { assertMatchingProbe, embed, validVector } from './embedding.mjs';
import { documentCapability, documentId, documentKind, documentVersion, readableDocument } from './group-doc-contract.mjs';
import { withActivationLock } from './lifecycle.mjs';
import { approvedIndex, outboxQdrant } from './outbox-index.mjs';
import { openOracleOutboxStore } from './outbox-oracle.mjs';

export { openOracleOutboxStore, oracleOutboxStore } from './outbox-oracle.mjs';

class SyncError extends Error {}

async function checked(code,action) {
  try { return await action(); }
  catch (error) {
    if (error instanceof SyncError) throw error;
    throw new SyncError(code);
  }
}

function splitDocument(text) {
  const chars = Array.from(text), parts = [];
  for (let start=0,chunk=0; start<chars.length; start+=chunkSize-chunkOverlap,chunk++) {
    if (chunk>102) throw new SyncError('INVALID_DOCUMENT_ROW');
    const value = chars.slice(start,start+chunkSize).join('');
    if (value.trim()) parts.push({chunk,value});
    if (start+chunkSize>=chars.length) break;
  }
  return parts;
}

// Version-scoped UUIDs make a repeated PUT idempotent, including retries after partial cleanup.
function pointId(version,chunk) {
  const bytes = createHash('sha256').update(version+':'+chunk).digest().subarray(0,16);
  bytes[6] = (bytes[6]&15)|0x80;
  bytes[8] = (bytes[8]&63)|0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}

function currentSource(group,doc,row,event) {
  if (event?.op==='delete') return row ? undefined : null;
  if (!row) return event ? undefined : null;
  const {revision,title,content} = row;
  if (!documentId(revision)) throw new SyncError('INVALID_DOCUMENT_ROW');
  if (event && revision>event.revision) return undefined;
  if (event && revision<event.revision) throw new SyncError('SOURCE_BEHIND');
  if (!readableDocument(title,content)) throw new SyncError('INVALID_DOCUMENT_ROW');
  const version = documentVersion(group,doc,revision,title,content);
  if (event && event.version_digest!==version) throw new SyncError('VERSION_MISMATCH');
  return {text:title+'\n'+content,ref:{scope:'group-document',capability:documentCapability,
    kind:documentKind,group_id:group,doc_id:doc,revision,version}};
}

async function stagePoints(source,approval,marker,embedder,verify) {
  const {profile,apiKey} = approval;
  const parts = splitDocument(source.text), points = [];
  for (let i=0; i<parts.length; i+=embeddingBatch-1) {
    const batch = parts.slice(i,i+embeddingBatch-1);
    await verify();
    await checked('EMBEDDING_FAILED',async ()=>{
      const [probe,...vectors] = await embedder(profile,[verificationText,...batch.map(part=>part.value)],{apiKey});
      assertMatchingProbe(profile,marker.vector,probe);
      if (vectors.length!==batch.length || !vectors.every(v=>validVector(v,profile.dimensions))) throw Error();
      for (const [index,{chunk}] of batch.entries()) {
        points.push({id:pointId(source.ref.version,chunk),vector:vectors[index],payload:{...source.ref,chunk}});
      }
    });
  }
  return points;
}

async function publication(active,action) {
  // Share A05's activation lock across all writers to this profile, including rebuild.
  for (let i=0; ; i++) {
    try { return await withActivationLock(active,action); }
    catch (error) {
      if (error.message!=='ACTIVATION_LOCKED' || i>=100) throw error;
      await delay(100);
    }
  }
}

export function prometheus({backlog,lagMs,dead}) {
  return `knowledge_index_outbox_backlog ${backlog}\nknowledge_index_sync_lag_ms ${lagMs}\nknowledge_index_outbox_dead_total ${dead}\n`;
}

/**
 * Async Store contract (Oracle uses UTC database time). claim atomically increments attempt_count
 * and returns the snake_case event plus an opaque lease_token, or null. Never settle an expired lease.
 * claim(leaseMs), owns(event):boolean, finish(event,{status,delayMs,errorCode}):boolean,
 * getDocument(groupId,docId):{revision,title,content}|null, listDocumentIds(groupId,afterId):number[],
 * replayDead(eventId):boolean, stats():{backlog,dead,lagMs}. close() belongs to the CLI's store factory.
 */
export function createOutboxWorker({store,embedder=embed,qdrantClient=outboxQdrant,
  leaseMs=600000,maxAttempts=5,baseDelayMs=1000,batchSize=20}) {
  if (![leaseMs,maxAttempts,baseDelayMs,batchSize].every(n=>Number.isSafeInteger(n) && n>0)) throw Error('INVALID_OPTIONS');

  async function context(group,event) {
    const authorize = ()=>checked('DOCUMENT_INDEX_UNAPPROVED',()=>approvedIndex(group));
    const approval = await authorize();
    async function guard() {
      if (event && !await store.owns(event)) throw new SyncError('LEASE_LOST');
      const current = await authorize();
      if (['active','generation','digest','fingerprint','apiKey'].some(key=>approval[key]!==current[key])) {
        throw new SyncError('DOCUMENT_INDEX_UNAPPROVED');
      }
    }
    let index;
    async function client() {
      await guard();
      return checked('QDRANT_FAILED',async ()=>{
        index ??= await qdrantClient(approval.profile);
        const marker = await index.readMarker();
        if (marker.approval!==approval.digest) throw new SyncError('INDEX_APPROVAL_MISMATCH');
        return {index,marker};
      });
    }
    async function sync(doc,orphanOnly=false) {
      const read = async ()=>currentSource(group,doc,await store.getDocument(group,doc),event);
      const source = await read();
      if (source===undefined || (orphanOnly && source)) return 'skipped';
      async function verify() {
        const latest = await read();
        if (latest===undefined || latest?.ref.version!==source?.ref.version) {
          throw new SyncError(event ? 'STALE_EVENT' : 'SOURCE_CHANGED');
        }
        await guard();
      }
      const {marker} = await client();
      const points = source ? await stagePoints(source,approval,marker,embedder,verify) : [];
      return checked('QDRANT_FAILED',()=>publication(approval.active,async ()=>{
        await verify();
        if (points.length) {
          await index.upsert(points);
          try { await verify(); }
          catch (error) {
            // A new revision may commit while PUT is in flight. Retract only this version.
            if (error instanceof SyncError && ['STALE_EVENT','SOURCE_CHANGED'].includes(error.message)) {
              await guard();
              await index.removeVersion(group,doc,source.ref.version);
              await index.refresh(marker,guard);
            }
            throw error;
          }
        }
        await index.removeExcept(group,doc,points.map(point=>point.id),source?.ref.revision);
        await index.refresh(marker,guard);
        return source ? 'upserted' : 'deleted';
      }));
    }
    return {sync,client,guard,approval};
  }

  async function processEvent(event) {
    const {group_id:group,doc_id:doc,revision,op} = event;
    if (![group,doc,revision].every(documentId) || !['delete','upsert'].includes(op)) throw new SyncError('INVALID_EVENT');
    const {sync} = await context(group,event);
    return sync(doc);
  }

  async function consume(event) {
    let outcome,status='done',delayMs=0,errorCode=null;
    try { outcome = await processEvent(event); }
    catch (error) {
      const code = error instanceof SyncError ? error.message : 'STORE_FAILED';
      if (code==='LEASE_LOST') return 'lost';
      if (code==='STALE_EVENT') outcome = 'skipped';
      else {
        errorCode = code;
        const permanent = ['DOCUMENT_INDEX_UNAPPROVED','INDEX_APPROVAL_MISMATCH','INVALID_EVENT',
          'INVALID_DOCUMENT_ROW','VERSION_MISMATCH'].includes(code);
        status = permanent || event.attempt_count>=maxAttempts ? 'dead' : 'pending';
        if (status==='pending') delayMs = Math.min(300000,baseDelayMs*2**(event.attempt_count-1));
        outcome = status==='dead' ? 'dead' : 'retried';
      }
    }
    return await store.finish(event,{status,delayMs,errorCode}) ? outcome : 'lost';
  }

  async function once(signal) {
    const counts = {claimed:0,upserted:0,deleted:0,skipped:0,retried:0,dead:0,lost:0};
    while (!signal?.aborted && counts.claimed<batchSize) {
      const event = await store.claim(leaseMs);
      if (!event) break;
      counts.claimed++;
      counts[await consume(event)]++;
    }
    const stats = await store.stats();
    return {counts,stats,prometheus:prometheus(stats)};
  }

  async function rebuild(group) {
    if (!documentId(group)) throw new SyncError('INVALID_GROUP');
    const {sync,client,guard,approval} = await context(group);
    const {index,marker} = await client();
    const old = new Set();
    await checked('QDRANT_FAILED',async ()=>{
      for await (const id of index.documentIds(group,guard)) old.add(id);
    });
    let after=0,upserted=0,deleted=0;
    for (;;) {
      const ids = await store.listDocumentIds(group,after);
      if (!ids.length) break;
      for (const id of ids) {
        if (!documentId(id) || id<=after) throw new SyncError('INVALID_DOCUMENT_ROW');
        if (await sync(id)==='upserted') upserted++;
        else deleted++;
        old.delete(id);
        after = id;
      }
    }
    for (const id of old) if (await sync(id,true)==='deleted') deleted++;
    // Also repair the count after a previously interrupted cleanup of the last point.
    if (!upserted && !deleted) await checked('QDRANT_FAILED',()=>publication(approval.active,()=>index.refresh(marker,guard)));
    return {upserted,deleted};
  }

  return {once,rebuild,replayDead:eventId=>store.replayDead(eventId)};
}

export async function runOutboxCli(args,{openStore=openOracleOutboxStore,signals=process,output=console.log,
  pollMs=2000,...options}={}) {
  const [mode,flag,id] = args;
  if (!args.length) return;
  const rebuild = mode==='rebuild' && flag==='--group' && /^[1-9]\d{0,14}$/.test(id);
  const replay = mode==='replay-dead' && flag==='--event-id' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id);
  if (!(args.length===1 && ['--once','--daemon'].includes(mode)) && !(args.length===3 && (rebuild || replay))) {
    throw new SyncError('INVALID_ARGUMENTS');
  }
  const controller = new AbortController();
  const stop = ()=>controller.abort();
  const daemon = mode==='--daemon';
  if (daemon) for (const name of ['SIGTERM','SIGINT']) signals.on(name,stop);
  try {
    do {
      try {
        const store = await openStore();
        try {
          const worker = createOutboxWorker({...options,store});
          if (rebuild) output(JSON.stringify({mode,...await worker.rebuild(Number(id))}));
          else if (replay) {
            if (!await worker.replayDead(id)) throw new SyncError('NOT_DEAD');
            output(JSON.stringify({mode,replayed:true}));
          } else output(JSON.stringify({mode,...await worker.once(controller.signal)}));
        } finally { await store.close(); }
      } catch (error) {
        if (!daemon) throw error;
        output(JSON.stringify({mode,error:'STORE_FAILED'}));
      }
      if (!daemon || controller.signal.aborted) break;
      await delay(pollMs,undefined,{signal:controller.signal}).catch(error=>{
        if (!controller.signal.aborted) throw error;
      });
    } while (!controller.signal.aborted);
  } finally {
    if (daemon) for (const name of ['SIGTERM','SIGINT']) signals.off(name,stop);
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  runOutboxCli(process.argv.slice(2)).catch(error=>{
    console.error(JSON.stringify({error:error instanceof SyncError ? error.message : 'OUTBOX_FAILED'}));
    process.exitCode = 1;
  });
}
