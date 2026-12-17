/**
 * 知识库向量索引构建模块。
 * 从 Oracle 只读快照流式读取公开或群组内容，按滑动窗口切分文本块、生成确定性点 ID，
 * 支持从旧集合复用未变更向量的同时在每批嵌入请求中携带探针防模型漂移，最终写入 Qdrant 并封口校验。
 */
import { createHash } from 'node:crypto';
import { chunkSize, chunkOverlap, embeddingBatch, verificationText } from './config.mjs';
import { assertMatchingProbe, embed } from './embedding.mjs';
import { indexStore } from './qdrant.mjs';
import { checkOracleSources, oracleSnapshot } from './oracle.mjs';

/** 按 Unicode 码点滑动窗口将源文本切分为重叠分片，自动跳过纯空白块。 */
function* chunks(content) {
  const characters = Array.from(content);
  for (let start=0,index=0; start<characters.length; start+=chunkSize-chunkOverlap,index++) {
    const end = start+chunkSize;
    const text = characters.slice(start,end).join('');
    if (text.trim()) yield {index,text};
    if (end >= characters.length) break;
  }
}

/** 将单个数据源的版本标识追加到快照摘要哈希中。 */
function addSource(hash, {kind,id,version,group_id}) {
  hash.update(`${kind}:${id}:${version}${group_id === undefined ? '' : `:${group_id}`}\n`);
}

/** 遍历 Oracle 公开只读快照并计算整体 SHA-256 摘要，供 syncIndex 判断源数据是否无变更。 */
export async function snapshotDigest({signal,onProgress} = {}) {
  const digest = createHash('sha256');
  let sources = 0;
  for await (const source of oracleSnapshot({signal})) {
    addSource(digest,source);
    if (++sources % 128 === 0) onProgress?.({stage:'scanning-sources',sources});
  }
  return digest.digest('hex');
}

/** 基于源类型、ID、内容版本、分片号与可选群组 ID 生成确定性 UUID 格式点 ID，使未变更分片可跨同步复用向量。 */
function pointId({kind,id,version,chunk,group_id}) {
  const group = group_id === undefined ? '' : `:${group_id}`;
  const bytes = createHash('sha256').update(`neko-knowledge-point-v1:${kind}:${id}:${version}:${chunk}${group}`).digest();
  // 按 RFC 4122 设定版本与变体位，满足 Qdrant UUID 点标识格式要求
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.subarray(0,16).toString('hex');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

/**
 * 构建新的 Qdrant 知识索引集合。
 * 若传入可复用的 previous 存储，会先核验其嵌入探针一致，再按批复用同 ID 旧向量、仅对新增或变更分片调用嵌入模型，
 * 并在所有点写入后执行 seal 封口写入总点数、探针向量与数据源快照摘要。
 */
export async function buildIndex(profile, previous, {signal,onProgress} = {}) {
  signal?.throwIfAborted();
  onProgress?.({stage:'checking-sources'});
  const {scope} = profile;
  const {ready} = await checkOracleSources({signal,scope});
  signal?.throwIfAborted();
  if (!ready) throw Error('ORACLE_SOURCES_NOT_READY');

  onProgress?.({stage:'checking-model'});
  const [probe] = await embed(profile,[verificationText],{signal});
  // 复用旧集合向量前必须确认旧集合的嵌入模型输出与本次构建的探针方向一致
  if (previous) await previous.checkEmbedding(probe,signal);
  signal?.throwIfAborted();
  const store = indexStore(profile);
  onProgress?.({stage:'creating-collection'});
  await store.create(signal);
  const batch = [];
  const digest = createHash('sha256');
  let points = 0, sources = 0, reused = 0;
  const report = stage => onProgress?.({stage,sources,points,reused});
  report('writing-points');
  // 刷新当前积攒的分片批次：先查旧集合可复用向量，仅对缺失项随探针文本一同嵌入并校验模型未中途切换
  async function writeBatch() {
    if (!batch.length) return;
    signal?.throwIfAborted();
    const cached = previous ? await previous.reuseVectors(batch.map(entry=>entry.id),signal) : new Map();
    const missing = batch.filter(entry=>!cached.has(entry.id));
    const reusedInBatch = cached.size;
    if (missing.length) {
      // 批首附带 verificationText 作为在线探针，防止构建期间底层嵌入模型版本被静默热替换
      const [batchProbe,...vectors] = await embed(profile,[verificationText,...missing.map(entry=>entry.text)],{signal});
      assertMatchingProbe(profile,probe,batchProbe);
      for (const [index,entry] of missing.entries()) cached.set(entry.id,vectors[index]);
    }
    signal?.throwIfAborted();
    await store.upsert(batch.map(({id,payload})=>({id,vector:cached.get(id),payload})),signal);
    points += batch.length;
    reused += reusedInBatch;
    batch.length = 0;
    report('writing-points');
  }
  for await (const source of oracleSnapshot({signal,scope})) {
    const {kind,id,version,content,group_id} = source;
    addSource(digest,source);
    let indexed = false;
    for (const {index,text} of chunks(content)) {
      if (!indexed) {
        indexed = true;
        sources++;
      }
      const payload = {kind,id,version,chunk:index,...(scope === 'group' ? {scope,group_id} : {})};
      batch.push({id:pointId(payload),text,payload});
      // 为随批附带的探针文本预留 1 个槽位，因此满 embeddingBatch - 1 条即触发写入
      if (batch.length === embeddingBatch-1) await writeBatch();
    }
  }
  await writeBatch();
  signal?.throwIfAborted();
  report('verifying-collection');
  // 校验写入总点数与基础检索可用后写入封口标记点（marker）
  await store.seal(points,probe,digest.digest('hex'),signal);
  signal?.throwIfAborted();
  return {collection:profile.collection,sources,points,reused};
}
