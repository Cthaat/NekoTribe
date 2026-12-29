import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { parseModelConfigBytes, readModelConfigFile } from '../../server/services/ai/model-source.ts';
import { credential, documentEmbeddingFingerprint, profileFingerprint, readProfile, versionPattern } from './config.mjs';
import { documentCapability, documentId, documentKind } from './group-doc-contract.mjs';
import { requestJson } from './http.mjs';
import { indexStore, indexStoreConnection } from './qdrant.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const label = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const category = 'group-knowledge-document';
const markerId = '00000000-0000-4000-8000-000000000000';

async function approvalFile(path,fields,limit,group) {
  if (!path || !isAbsolute(path)) throw Error('UNAPPROVED');
  const info = await stat(path);
  if (!info.isFile() || info.size>limit) throw Error('UNAPPROVED');
  const bytes = await readFile(path);
  if (bytes.length>limit) throw Error('UNAPPROVED');
  const raw = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
  const record = JSON.parse(raw);
  const {bindingId,approvalGeneration,groupIds} = record;
  // Both records are flat. Count JSON names before duplicate keys can be hidden by JSON.parse.
  if (Object.keys(record).length!==fields || raw.match(/"(?:[^"\\]|\\.)*"\s*:/g)?.length!==fields ||
      typeof bindingId!=='string' || !label.test(bindingId) ||
      typeof approvalGeneration!=='string' || !label.test(approvalGeneration) ||
      !Array.isArray(groupIds) || groupIds.length>128 || !groupIds.every(documentId) ||
      new Set(groupIds).size!==groupIds.length || !groupIds.includes(group)) throw Error('UNAPPROVED');
  return {record,digest:sha256(bytes)};
}

// Generation permission cannot authorize a different embedding provider. Require both A05 records.
export async function approvedIndex(group) {
  const env = process.env;
  const generation = await approvalFile(env.AI_B23_KNOWLEDGE_DOC_GENERATION_APPROVAL_FILE,7,4096,group);
  const {purpose,dataCategories,profile:profileId,configSha256} = generation.record;
  if (purpose!=='knowledge_answer' || !Array.isArray(dataCategories) || !dataCategories.includes(category) ||
      new Set(dataCategories).size!==dataCategories.length ||
      !dataCategories.every(value=>[category,'group-post','group-comment'].includes(value)) ||
      typeof profileId!=='string' || typeof configSha256!=='string' || !versionPattern.test(configSha256)) throw Error('UNAPPROVED');
  const {bytes,router} = env.AI_MODEL_CONFIG_FILE ? await readModelConfigFile(env.AI_MODEL_CONFIG_FILE)
    : parseModelConfigBytes(Buffer.from(env.AI_MODEL_CONFIG_JSON ?? ''));
  if (sha256(bytes)!==configSha256) throw Error('UNAPPROVED');
  const {apiKeyEnv} = router.selectTextProfile(profileId);
  if (apiKeyEnv && !/^[!-~]+$/.test(env[apiKeyEnv] ?? '')) throw Error('UNAPPROVED');

  const active = env.AI_B23_KNOWLEDGE_DOC_ACTIVE_PROFILE;
  if (!active || !isAbsolute(active)) throw Error('UNAPPROVED');
  const profile = await readProfile(active,'group-document');
  const {record,digest} = await approvalFile(env.AI_B23_KNOWLEDGE_DOC_EMBEDDING_APPROVAL_FILE,6,16384,group);
  if (record.purpose!=='knowledge_index_embedding' || record.dataCategory!==category ||
      record.embeddingFingerprint!==documentEmbeddingFingerprint(profile)) throw Error('UNAPPROVED');
  const apiKey = profile.keyEnv ? credential(env[profile.keyEnv]) : undefined;
  return {active,profile,apiKey,digest,generation:generation.digest,fingerprint:profileFingerprint(profile)};
}

function filter(group,doc) {
  const keys = {scope:'group-document',capability:documentCapability,kind:documentKind,group_id:group};
  if (doc!==undefined) keys.doc_id = doc;
  return {must:Object.entries(keys).map(([key,value])=>({key,match:{value}}))};
}

export function outboxQdrant(profile) {
  const store = indexStore(profile);
  const {url,headers} = indexStoreConnection();
  const root = url+'/collections/'+profile.collection+'/points/';
  async function post(operation,body) {
    const response = await requestJson(root+operation,{method:'POST',body,headers,timeout:30000});
    if (response?.status!=='ok' || !response.result) throw Error('INDEX_RESPONSE_INVALID');
    return response.result;
  }
  async function remove(selector) {
    const result = await post('delete?wait=true',{filter:selector});
    if (result.status!=='completed') throw Error('INDEX_WRITE_INCOMPLETE');
  }

  return {
    readMarker:()=>store.readEmbeddingMarker(),
    upsert:points=>store.upsert(points),
    removeExcept(group,doc,keep,revision) {
      const selector = filter(group,doc);
      if (keep.length) {
        selector.must.push({key:'revision',range:{lte:revision}});
        selector.must_not = [{has_id:keep}];
      }
      return remove(selector);
    },
    removeVersion(group,doc,version) {
      const selector = filter(group,doc);
      selector.must.push({key:'version',match:{value:version}});
      return remove(selector);
    },
    async *documentIds(group,guard) {
      let offset;
      do {
        await guard();
        const page = await post('scroll',{filter:filter(group),limit:100,offset,
          with_payload:['group_id','doc_id'],with_vector:false});
        if (!Array.isArray(page.points) || page.points.length>100 || page.next_page_offset===offset ||
            (page.next_page_offset!==null && typeof page.next_page_offset!=='string')) throw Error('INDEX_RESPONSE_INVALID');
        for (const {payload} of page.points) {
          if (payload?.group_id!==group || !documentId(payload.doc_id)) throw Error('INDEX_RESPONSE_INVALID');
          yield payload.doc_id;
        }
        offset = page.next_page_offset;
      } while (offset!==null);
    },
    async refresh(marker,guard) {
      // The active marker is included in exact counts. Its old full-build snapshot no longer applies.
      await guard();
      const {count} = await post('count',{exact:true});
      if (!Number.isSafeInteger(count) || count<1) throw Error('INDEX_COUNT_INVALID');
      const payload = {fingerprint:profileFingerprint(profile),points:count-1,approval:marker.approval};
      await guard();
      await store.upsert([{id:markerId,vector:marker.vector,payload}]);
      await guard();
      if (!await store.hasExpectedPoints(payload.points)) throw Error('INDEX_INCOMPLETE');
    },
  };
}
