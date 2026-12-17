/**
 * 知识库向量索引 Qdrant REST 存储适配器。
 * 统一封装集合创建、同步点写入、向量复用读取、公开/群组/群组文档三类范围的过滤检索与源级去重，
 * 并通过保留的固定 UUID 封口标记点（markerId）验证集合指纹、点总数、探针向量与审批溯源完整性。
 */
import { baseUrl, credential, groupSourceKinds, profileFingerprint, validCandidate, validGroupId, versionPattern } from './config.mjs';
import { assertMatchingProbe, validVector } from './embedding.mjs';
import { requestJson } from './http.mjs';
import { documentCapability, documentId, documentKind } from './group-doc-contract.mjs';

// 保留的固定封口标记点 ID：与数据点共处同一集合，检索时由 must_not 过滤排除，用于存储指纹、点总数与探针向量
const markerId = '00000000-0000-4000-8000-000000000000';

/** 读取并校验 Qdrant 服务连接地址与可选 API Key 请求头。 */
export function indexStoreConnection() {
  const url = baseUrl(process.env.AI_INDEX_QDRANT_URL);
  const key = process.env.AI_INDEX_QDRANT_KEY;
  const headers = key === undefined ? undefined : {'api-key':credential(key)};
  return {url,headers};
}

/** 为指定索引配置创建绑定集合与指纹的 Qdrant 操作实例。 */
export function indexStore(profile) {
  const {url,headers} = indexStoreConnection();
  const root = `${url}/collections/${profile.collection}`;
  const fingerprint = profileFingerprint(profile);
  const group = profile.scope === 'group';
  const documents = profile.scope === 'group-document';

  // 统一发送 Qdrant 集合子路径请求，并在往返前后检测取消信号与 status==='ok' 信封
  async function call(path, options) {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const response = await requestJson(root+path, {...options,headers}).catch(error => {
      signal?.throwIfAborted();
      throw error;
    });
    signal?.throwIfAborted();
    if (response?.status !== 'ok' || !Object.hasOwn(response,'result')) throw Error('INDEX_RESPONSE_INVALID');
    return response.result;
  }

  // 查询集合精确总点数（包含封口标记点）
  async function count(signal) {
    const result = await call('/points/count',{method:'POST',body:{exact:true},signal});
    if (!Number.isSafeInteger(result?.count) || result.count < 0) throw Error('INDEX_COUNT_INVALID');
    return result.count;
  }

  // 已封口集合的总点数必须严格等于业务分片点数 + 1 个 marker 点
  async function hasExpectedPoints(points, signal) {
    return await count(signal) === points + 1;
  }

  async function exists(signal) {
    const result = await call('/exists',{signal});
    if (typeof result?.exists !== 'boolean') throw Error('INDEX_RESPONSE_INVALID');
    return result.exists;
  }

  // 同步等待点写入落盘（wait=true），并断言写入状态为 completed
  async function upsert(points, signal) {
    const result = await call('/points?wait=true',{method:'PUT',body:{points},timeout:30000,signal});
    if (result?.status !== 'completed') throw Error('INDEX_WRITE_INCOMPLETE');
  }

  // 检索群组知识文档：排除 marker 点并强制限定 scope/capability/kind/group_id，按 12 倍过采样后按 doc_id 去重并逐条校验字段
  async function searchDocuments(vector, limit, signal, groupId) {
    if (!documents || !documentId(groupId)) throw Error('INDEX_SCOPE_MISMATCH');
    const pointLimit = Math.min(256,limit*12);
    const filter = {must_not:[{has_id:[markerId]}],must:[
      {key:'scope',match:{value:'group-document'}},
      {key:'capability',match:{value:documentCapability}},
      {key:'kind',match:{value:documentKind}},
      {key:'group_id',match:{value:groupId}}
    ]};
    const result = await call('/points/query',{
      method:'POST',signal,timeout:5000,limit:131072,
      body:{query:vector,limit:pointLimit,filter,with_vector:false,
        with_payload:['scope','capability','kind','group_id','doc_id','revision','version','chunk']},
    });
    if (!Array.isArray(result?.points) || result.points.length > pointLimit) throw Error('INDEX_RESPONSE_INVALID');
    const seen = new Set(), candidates = [];
    for (const point of result.points) {
      const row = point?.payload;
      // 即使结果已达 limit 仍继续校验全部返回点，确保集合内无跨群组或畸形数据泄漏
      if (row?.scope !== 'group-document' || row.capability !== documentCapability || row.kind !== documentKind ||
          row.group_id !== groupId || !documentId(row.doc_id) || !documentId(row.revision) ||
          typeof row.version !== 'string' || !versionPattern.test(row.version) ||
          !Number.isInteger(row.chunk) || row.chunk < 0 || row.chunk > 102) throw Error('INDEX_CANDIDATE_INVALID');
      if (candidates.length >= limit || seen.has(row.doc_id)) continue;
      seen.add(row.doc_id);
      const {kind,group_id,doc_id,revision,version,chunk} = row;
      candidates.push({kind,group_id,doc_id,revision,version,chunk});
    }
    return candidates;
  }

  // 检索公开或群组内容：排除 marker 点并附加范围过滤器，按 `kind:id` 去重返回 top-limit 源候选
  async function query(vector, limit, signal, {includeGroups = true, groupId} = {}) {
    const pointLimit = Math.min(256,limit*12);
    const filter = {must_not:[{has_id:[markerId]}]};
    const withPayload = ['kind','id','version','chunk'];
    if (group) {
      filter.must = [{key:'scope',match:{value:'group'}},{key:'kind',match:{any:groupSourceKinds}}];
      if (groupId !== undefined) filter.must.push({key:'group_id',match:{value:groupId}});
      withPayload.push('scope','group_id');
    } else if (!includeGroups) {
      filter.must_not.push({key:'kind',match:{any:groupSourceKinds}});
    }
    const result = await call('/points/query',{
      method:'POST',signal,timeout:5000,limit:131072,
      body:{query:vector,limit:pointLimit,with_payload:withPayload,with_vector:false,filter},
    });
    if (!Array.isArray(result?.points) || result.points.length > pointLimit) throw Error('INDEX_RESPONSE_INVALID');
    const seen = new Set(), candidates = [];
    for (const point of result.points) {
      const payload = point?.payload;
      if (!validCandidate(payload)) throw Error('INDEX_CANDIDATE_INVALID');
      const {kind,id,version,chunk} = payload;
      if (group && (!groupSourceKinds.includes(kind) || payload.scope !== 'group' || !validGroupId(payload.group_id) ||
          (groupId !== undefined && payload.group_id !== groupId))) throw Error('INDEX_CANDIDATE_INVALID');
      if (!includeGroups && groupSourceKinds.includes(kind)) throw Error('INDEX_CANDIDATE_INVALID');
      if (chunk !== undefined && (!Number.isInteger(chunk) || chunk < 0 || chunk > 102)) throw Error('INDEX_CANDIDATE_INVALID');
      const key = `${kind}:${id}`;
      if (candidates.length < limit && !seen.has(key)) {
        seen.add(key);
        candidates.push({kind,id,version,...(chunk === undefined ? {} : {chunk})});
        // 群组检索不提前跳出，保证对所有返回点完成跨群组归属校验
        if (!group && candidates.length === limit) break;
      }
    }
    return candidates;
  }

  // 解析并校验封口标记点载荷中的配置指纹、点总数、可选审批摘要与快照摘要
  function markerInfo(marker) {
    const payload = marker?.payload;
    if (marker?.id !== markerId || payload?.fingerprint !== fingerprint ||
        !Number.isSafeInteger(payload.points) || payload.points < 0 || payload.points >= Number.MAX_SAFE_INTEGER ||
        (payload.approval !== undefined && (typeof payload.approval !== 'string' || !versionPattern.test(payload.approval))) ||
        (payload.snapshot !== undefined && (typeof payload.snapshot !== 'string' || !versionPattern.test(payload.snapshot)))) throw Error('INDEX_PROFILE_MISMATCH');
    return {points:payload.points,snapshot:payload.snapshot,...(payload.approval === undefined ? {} : {approval:payload.approval})};
  }

  async function checkMarker(signal) {
    return markerInfo(await call(`/points/${markerId}`,{signal,timeout:3000}));
  }

  // 同时读取封口标记点的载荷与探针向量（用于校验模型版本一致性）
  async function readEmbeddingMarker(signal, {allowMissing = false} = {}) {
    const rows = await call('/points', {
      method:'POST', signal, timeout:3000, limit:262144,
      body:{ids:[markerId],with_payload:true,with_vector:true},
    });
    if (allowMissing && Array.isArray(rows) && rows.length === 0) return null;
    if (!Array.isArray(rows) || rows.length !== 1) throw Error('INDEX_PROFILE_MISMATCH');
    const marker = rows[0];
    const info = markerInfo(marker);
    if (!validVector(marker.vector,profile.dimensions)) throw Error('EMBEDDING_REVISION_MISMATCH');
    return {...info,vector:marker.vector};
  }

  async function checkEmbedding(probe, signal) {
    const {vector,...info} = await readEmbeddingMarker(signal);
    assertMatchingProbe(profile,vector,probe);
    return info;
  }

  return {
    exists, hasExpectedPoints,
    // 新建 Cosine 距离集合；若同名集合已存在则拒绝覆盖
    async create(signal) {
      if (await exists(signal)) throw Error('INDEX_COLLECTION_EXISTS');
      signal?.throwIfAborted();
      if (await call('',{method:'PUT',body:{vectors:{size:profile.dimensions,distance:'Cosine'}},signal}) !== true) throw Error('INDEX_CREATE_FAILED');
    },
    upsert, checkMarker, readEmbeddingMarker, checkEmbedding, searchDocuments,
    async search(vector, limit, signal, options) {
      if (group || documents) throw Error('INDEX_SCOPE_MISMATCH');
      return query(vector,limit,signal,options);
    },
    async searchGroup(vector, limit, signal, groupId) {
      if (!group || !validGroupId(groupId)) throw Error('INDEX_SCOPE_MISMATCH');
      return query(vector,limit,signal,{groupId});
    },
    // 安全删除已退役集合：先确认集合存在且 marker 指纹匹配（防误删未托管或异指纹集合），再执行 DELETE
    async removeRetired() {
      if (!await exists()) return null;
      try {
        await checkMarker();
      } catch (error) {
        if (error.message === 'NOT_FOUND') return 'INDEX_MARKER_MISSING';
        if (error.message === 'INDEX_PROFILE_MISMATCH') return 'INDEX_PROFILE_MISMATCH';
        throw error;
      }
      if (await call('',{method:'DELETE',timeout:30000}) !== true) throw Error('INDEX_DELETE_FAILED');
      return null;
    },
    // 增量同步时按确定性点 ID 批量回捞旧集合向量以跳过重复嵌入计算
    async reuseVectors(ids, signal) {
      const rows = await call('/points',{method:'POST',limit:2*1024*1024,signal,
        body:{ids,with_payload:false,with_vector:true}});
      if (!Array.isArray(rows) || rows.length > ids.length) throw Error('INDEX_RESPONSE_INVALID');
      const result = new Map();
      for (const row of rows) {
        if (!ids.includes(row?.id) || result.has(row.id) || !validVector(row.vector,profile.dimensions)) throw Error('INVALID_VECTORS');
        result.set(row.id,row.vector);
      }
      return result;
    },
    // 构建封口：核对数据点总数与非空时的基础可检索性，随后写入含指纹、点数、探针与可选审批摘要的 marker 点
    async seal(points, probe, snapshot, signal, approval) {
      if (await count(signal) !== points || (!documents && (await query(probe,1,signal)).length !== (points > 0 ? 1 : 0))) throw Error('INDEX_VERIFICATION_FAILED');
      signal?.throwIfAborted();
      await upsert([{id:markerId,vector:probe,payload:{fingerprint,points,snapshot,...(approval === undefined ? {} : {approval})}}],signal);
    },
    // 激活前全量校验：核对探针向量、封口后总点数（points+1）及可检索性
    async verify(probe, signal) {
      const {points} = await checkEmbedding(probe,signal);
      if (!await hasExpectedPoints(points,signal) || (await query(probe,1,signal)).length !== (points > 0 ? 1 : 0)) throw Error('INDEX_VERIFICATION_FAILED');
      return points;
    },
  };
}
