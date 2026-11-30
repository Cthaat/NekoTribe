import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { configuredB23Authority } from '../../server/database/b23-authority.mjs';
import { chunkSize, chunkOverlap, credential, documentEmbeddingFingerprint, embeddingBatch, profileFingerprint, readProfile, verificationText } from './config.mjs';
import { assertMatchingProbe, embed } from './embedding.mjs';
import { approvedGroupCapability, documentCapability, documentId, documentKind, documentVersion, readableDocument } from './group-doc-contract.mjs';
import { openReadOnlySnapshot, readApprovedGroupPage } from './oracle.mjs';
import { indexStore } from './qdrant.mjs';
import { withActivationLock } from './lifecycle.mjs';

const label = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const pageSize = 20;
const readDocs = 'SELECT d.doc_id,d.revision,d.title,d.content FROM n_group_knowledge_docs d INNER JOIN n_groups g ' +
  'ON g.group_id=d.group_id AND g.is_active=1 AND g.is_deleted=0 WHERE d.group_id=:group_id';

async function currentApproval(profilePath, legacy = false) {
  const path = legacy ? process.env.AI_B23_KNOWLEDGE_GROUP_EMBEDDING_APPROVAL_FILE
    : process.env.AI_B23_KNOWLEDGE_DOC_EMBEDDING_APPROVAL_FILE;
  if (!path || !isAbsolute(path) || !profilePath || !isAbsolute(profilePath)) throw Error('DOCUMENT_INDEX_UNAPPROVED');
  const profile = await readProfile(profilePath, legacy ? 'group' : 'group-document');
  const bytes = await readFile(path);
  if (bytes.length > 16384) throw Error('DOCUMENT_INDEX_UNAPPROVED');
  const approval = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes));
  if (!approval || Object.keys(approval).length !== 6) throw Error('DOCUMENT_INDEX_UNAPPROVED');
  const {bindingId,approvalGeneration,purpose,dataCategory,dataCategories,groupIds,embeddingFingerprint} = approval;
  const categoriesMatch = legacy
    ? Array.isArray(dataCategories) && dataCategories.length === 2 &&
      dataCategories.includes('group-post') && dataCategories.includes('group-comment')
    : dataCategory === 'group-knowledge-document';
  if (typeof bindingId !== 'string' || !label.test(bindingId) || typeof approvalGeneration !== 'string' ||
      !label.test(approvalGeneration) || purpose !== 'knowledge_index_embedding' || !categoriesMatch ||
      !Array.isArray(groupIds) || !groupIds.length || groupIds.length > 128 || !groupIds.every(documentId) ||
      new Set(groupIds).size !== groupIds.length || embeddingFingerprint !== documentEmbeddingFingerprint(profile)) throw Error('DOCUMENT_INDEX_UNAPPROVED');
  const apiKey = profile.keyEnv ? credential(process.env[profile.keyEnv]) : undefined;
  return { profile, legacy, groups:new Set(groupIds), digest:createHash('sha256').update(bytes).digest('hex'), apiKey };
}

async function requireSameApproval(profilePath, prior, signal) {
  const current = await currentApproval(profilePath,prior.legacy);
  if (current.digest !== prior.digest || current.apiKey !== prior.apiKey ||
      profileFingerprint(current.profile) !== profileFingerprint(prior.profile)) throw Error('DOCUMENT_INDEX_UNAPPROVED');
  signal?.throwIfAborted();
}

async function withSnapshot(signal, action, requireDocumentSchema = true) {
  const {connection,options} = await openReadOnlySnapshot(signal);
  try {
    if (requireDocumentSchema) {
      const authority = await configuredB23Authority();
      if (!authority) throw Error('DOCUMENT_SCHEMA_UNAVAILABLE');
      await authority.assertSchemaReady({ async execute(sql, binds = {}) {
        if (!/^SELECT\b/i.test(sql.trim())) throw Error('DOCUMENT_SCHEMA_UNAVAILABLE');
        return connection.execute(sql, binds, options);
      } });
    }
    return await action(connection, options);
  } finally { await connection.close(); }
}

async function requireViewer(connection, options, group, viewer) {
  const {rows} = await connection.execute(
    `SELECT g.group_id FROM n_groups g
     JOIN n_group_members m ON m.group_id=g.group_id AND m.status='active' AND m.user_id=:viewer_id
     JOIN n_users u ON u.user_id=m.user_id AND u.is_active=1 AND u.status='active'
     WHERE g.group_id=:group_id AND g.is_active=1 AND g.is_deleted=0`,
    {group_id:group,viewer_id:viewer}, options);
  if (rows?.length !== 1) throw Error('DOCUMENT_INDEX_FORBIDDEN');
}

function checkedRow(row, group) {
  const {DOC_ID:id,REVISION:revision,TITLE:title,CONTENT:content} = row;
  if (!documentId(id) || !documentId(revision) || !readableDocument(title,content)) throw Error('INVALID_DOCUMENT_ROW');
  return {kind:documentKind,group_id:group,doc_id:id,revision,version:documentVersion(group,id,revision,title,content),
    text:title+'\n'+content};
}

async function findDocument(connection, options, reference) {
  const {rows} = await connection.execute(readDocs+' AND d.doc_id=:doc_id AND d.revision=:revision',
    {group_id:reference.group_id,doc_id:reference.doc_id,revision:reference.revision}, options);
  if (!rows || rows.length > 1) throw Error('INVALID_DOCUMENT_ROW');
  if (!rows[0]) return null;
  const current = checkedRow(rows[0],reference.group_id);
  return current.version === reference.version ? current : null;
}

async function approvedEmbed(path, approval, strings, signal) {
  await requireSameApproval(path,approval,signal);
  // Record the attempt before the outbound request, including when approval changes in flight.
  console.info(JSON.stringify({event:approval.legacy ? 'group-knowledge-embedding' : 'knowledge-document-embedding',inputs:strings.length}));
  const result = await embed(approval.profile,strings,{signal,apiKey:approval.apiKey});
  await requireSameApproval(path,approval,signal);
  return result;
}

export async function searchApprovedGroup({query,limit,groupId,viewerId}, signal, path) {
  const approval = await currentApproval(path,true);
  if (!approval.groups.has(groupId)) throw Error('GROUP_INDEX_UNAPPROVED');
  const store = indexStore(approval.profile);
  const {points,vector:storedProbe,approval:publishedApproval} = await store.readEmbeddingMarker(signal);
  if (publishedApproval !== approval.digest || !await store.hasExpectedPoints(points,signal)) {
    throw Error('INDEX_APPROVAL_PROVENANCE_UNAVAILABLE');
  }
  await withSnapshot(signal,(connection,options)=>requireViewer(connection,options,groupId,viewerId),false);
  const [probe,vector] = await approvedEmbed(path,approval,[verificationText,query],signal);
  assertMatchingProbe(approval.profile,storedProbe,probe);
  const hits = await store.searchGroup(vector,limit,signal,groupId);
  const candidates = await withSnapshot(signal,async (connection,options)=>{
    await requireViewer(connection,options,groupId,viewerId);
    const current = [];
    for (const hit of hits) {
      if (await findApprovedLegacySource(connection,options,{...hit,group_id:groupId})) current.push(hit);
    }
    return current;
  },false);
  await requireSameApproval(path,approval,signal);
  return {version:1,capability:approvedGroupCapability,group_id:groupId,candidates};
}

export async function searchGroupDocuments({query,limit,groupId,viewerId}, signal) {
  const path = process.env.AI_B23_KNOWLEDGE_DOC_ACTIVE_PROFILE;
  const approval = await currentApproval(path);
  if (!approval.groups.has(groupId)) throw Error('DOCUMENT_INDEX_UNAPPROVED');
  const store = indexStore(approval.profile);
  const {points,vector:storedProbe,approval:publishedApproval} = await store.readEmbeddingMarker(signal);
  if (publishedApproval !== approval.digest || !await store.hasExpectedPoints(points,signal)) {
    throw Error('INDEX_APPROVAL_PROVENANCE_UNAVAILABLE');
  }
  await withSnapshot(signal,(connection,options)=>requireViewer(connection,options,groupId,viewerId));
  const [probe,vector] = await approvedEmbed(path,approval,[verificationText,query],signal);
  assertMatchingProbe(approval.profile,storedProbe,probe);
  const hits = await store.searchDocuments(vector,limit,signal,groupId);
  const candidates = await withSnapshot(signal,async (connection,options)=>{
    await requireViewer(connection,options,groupId,viewerId);
    const current = [];
    for (const ref of hits) if (await findDocument(connection,options,ref)) current.push(ref);
    return current;
  });
  await requireSameApproval(path,approval,signal);
  return {version:1,capability:documentCapability,group_id:groupId,candidates};
}

function chunks(text) {
  const characters = Array.from(text), output = [];
  for (let offset=0, chunk=0; offset<characters.length; offset+=chunkSize-chunkOverlap, chunk++) {
    const value = characters.slice(offset,offset+chunkSize).join('');
    if (chunk>102) throw Error('INVALID_DOCUMENT_ROW');
    if (value.trim()) output.push({chunk,value});
    if (offset+chunkSize>=characters.length) break;
  }
  return output;
}

export async function rebuildGroupDocuments(path,signal) {
  const active = process.env.AI_B23_KNOWLEDGE_DOC_ACTIVE_PROFILE;
  if (!active || !isAbsolute(active) || active === path) throw Error('DOCUMENT_INDEX_UNAPPROVED');
  return withActivationLock(active,()=>buildAndActivate(path,active,signal));
}

export async function rebuildApprovedGroup(path,active,signal) {
  if (!active || path === active) throw Error('GROUP_INDEX_UNAPPROVED');
  return withActivationLock(active,()=>buildAndActivate(path,active,signal,true));
}

async function findApprovedLegacySource(connection,options,ref) {
  const [source] = await readApprovedGroupPage(connection,options,ref.kind,ref.group_id,ref.id-1,ref.id);
  return source?.version === ref.version ? source : null;
}

async function readPage(signal,group,kind,after,legacy) {
  return withSnapshot(signal,async (connection,options)=>{
    if (legacy) return readApprovedGroupPage(connection,options,kind,group,after);
    const {rows} = await connection.execute(readDocs+
      ' AND d.doc_id>:after_id ORDER BY d.doc_id FETCH FIRST :page_size ROWS ONLY',
    {group_id:group,after_id:after,page_size:pageSize},options);
    if (!rows || rows.length>pageSize) throw Error('INVALID_DOCUMENT_ROW');
    return rows.map(row=>checkedRow(row,group));
  },!legacy);
}

async function* approvedSources(signal,groups,legacy) {
  for (const group of [...groups].sort((a,b)=>a-b)) {
    for (const kind of (legacy ? ['group_post','group_comment'] : [documentKind])) {
      let after = 0;
      for (;;) {
        const rows = await readPage(signal,group,kind,after,legacy);
        if (!rows.length) break;
        for (const row of rows) {
          const id = legacy ? row.id : row.doc_id;
          if (!documentId(id) || id <= after) throw Error('INVALID_SOURCE_ROW');
          after = id;
          yield row;
        }
      }
    }
  }
}

async function buildAndActivate(path,active,signal,legacy=false) {
  const approval = await currentApproval(path,legacy);
  const store = indexStore(approval.profile);
  const [probe] = await approvedEmbed(path,approval,[verificationText],signal);
  await store.create(signal);
  let sources = 0, points = 0;
  const snapshot = createHash('sha256');
  for await (const {text,...ref} of approvedSources(signal,approval.groups,legacy)) {
    if (!text || Buffer.byteLength(text,'utf8') > (legacy ? 65536 : 65793)) continue;
    const parts = chunks(text);
    const verify = ()=>withSnapshot(signal,(connection,options)=>legacy
      ? findApprovedLegacySource(connection,options,ref) : findDocument(connection,options,ref),!legacy);
    const staged = [];
    for (let i=0; i<parts.length; i+=embeddingBatch-1) {
      const batch = parts.slice(i,i+embeddingBatch-1);
      if (!await verify()) throw Error('INDEX_SOURCE_CHANGED');
      const [batchProbe,...vectors] = await approvedEmbed(path,approval,[verificationText,...batch.map(part=>part.value)],signal);
      assertMatchingProbe(approval.profile,probe,batchProbe);
      staged.push(...batch.map(({chunk},index)=>({
        id:randomUUID(),vector:vectors[index],payload:{...ref,chunk,scope:approval.profile.scope,
          ...(legacy ? {} : {capability:documentCapability})}
      })));
    }
    if (!await verify()) throw Error('INDEX_SOURCE_CHANGED');
    await requireSameApproval(path,approval,signal);
    if (staged.length) await store.upsert(staged,signal);
    points += staged.length;
    snapshot.update(ref.version);
    sources++;
  }
  await requireSameApproval(path,approval,signal);
  await store.seal(points,probe,snapshot.digest('hex'),signal,approval.digest);
  if (!await store.hasExpectedPoints(points,signal)) throw Error('INDEX_INCOMPLETE');
  const temporary = active + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary,JSON.stringify(approval.profile)+'\n',{flag:'wx',mode:0o600});
    await requireSameApproval(path,approval,signal);
    await rename(temporary,active);
  } finally { await rm(temporary,{force:true}); }
  return {sources,points,capability:legacy ? approvedGroupCapability : documentCapability};
}
