/**
 * 知识库公开索引的增量同步与自愈重建模块。
 * 在保持旧集合持续服务的前提下：先恢复遗留发布日志并评估当前激活集合健康度与数据源快照摘要，
 * 无变更时直接短路；有变更或旧集合残缺/缺失时创建新托管同步集合、复用未变向量并原子切换激活配置。
 */
import { randomUUID } from 'node:crypto';
import { profileFingerprint, readProfile, verificationText } from './config.mjs';
import { assertMatchingProbe, embed } from './embedding.mjs';
import { indexStore } from './qdrant.mjs';
import { publish, recover } from './lifecycle.mjs';

/**
 * 执行一次知识库公开索引同步。
 * 若当前集合完整且快照摘要与 Oracle 一致则返回 changed=false；否则构建新同步集合并登记进托管账本后原子发布。
 */
export async function syncIndex(activePath, loadBuilder = () => import('./build.mjs'), {signal,onProgress} = {}) {
  signal?.throwIfAborted();
  await recover(activePath);
  signal?.throwIfAborted();
  const profile = await readProfile(activePath);
  const expected = profileFingerprint(profile);
  const previous = indexStore(profile);
  onProgress?.({stage:'checking-active'});
  const available = await previous.exists(signal);
  signal?.throwIfAborted();
  const { buildIndex, snapshotDigest } = await loadBuilder();
  let reusable;
  let incomplete = false;
  if (available) {
    // 读取旧集合标记并校验探针与点总数；仅在旧集合完整且带快照摘要时可短路跳过重建并复用旧向量
    const marker = await previous.readEmbeddingMarker(signal,{allowMissing:true});
    if (marker) {
      const [probe] = await embed(profile,[verificationText],{signal});
      assertMatchingProbe(profile,marker.vector,probe);
    }
    incomplete = !marker || !await previous.hasExpectedPoints(marker.points,signal);
    if (marker && !incomplete && marker.snapshot) {
      onProgress?.({stage:'scanning-sources',sources:0});
      if (marker.snapshot === await snapshotDigest({signal,onProgress})) {
        // 扫描耗时较长，短路返回前再次确认激活配置未被其他操作替换
        const current = await readProfile(activePath);
        signal?.throwIfAborted();
        if (profileFingerprint(current) !== expected) throw Error('ACTIVE_PROFILE_CHANGED');
        return {changed:false,collection:profile.collection};
      }
      reusable = previous;
    }
  }

  signal?.throwIfAborted();
  // 分配唯一的托管同步集合名（neko_knowledge_sync_<uuid>），避免原地覆盖正在提供检索的旧集合
  const next = {...profile,collection:`neko_knowledge_sync_${randomUUID().replaceAll('-','')}`};
  const result = await buildIndex(next,reusable,{signal,onProgress});
  signal?.throwIfAborted();
  // Once publication starts, allow its journal and lock to finish together.
  onProgress?.({stage:'publishing',points:result.points,sources:result.sources,reused:result.reused});
  await publish(activePath,next,{expected,managed:true});
  return {changed:true,previous:profile.collection,...result,
    ...(incomplete ? {recoveredIncompleteCollection:true} : {}),
    ...(!available ? {recoveredMissingCollection:true} : {})};
}
