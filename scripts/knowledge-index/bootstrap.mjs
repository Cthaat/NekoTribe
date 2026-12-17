/**
 * 知识库向量索引的校验、激活、首次引导（bootstrap）、配置切换（switch）与群组重建编排模块。
 * 协调 config/embedding/qdrant/lifecycle/build 各子模块，确保只有通过探针与点数校验的集合才会被原子发布为激活索引。
 */
import { realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { profileFingerprint, readProfile, verificationText } from './config.mjs';
import { embed } from './embedding.mjs';
import { activeProfileFingerprint, publish, recover } from './lifecycle.mjs';
import { indexStore } from './qdrant.mjs';

/** 使用固定验证文本生成嵌入探针并核验目标 Qdrant 集合的向量版本、封口标记与点总数。 */
export async function verifyIndex(profile, {signal, onProgress} = {}) {
  signal?.throwIfAborted();
  onProgress?.({stage:'checking-candidate'});
  const [vector] = await embed(profile, [verificationText], {signal});
  const points = await indexStore(profile).verify(vector,signal);
  signal?.throwIfAborted();
  return {collection:profile.collection, points};
}

/** 先校验候选索引完整性与模型一致性，再携带预期旧指纹以防并发覆盖的方式原子发布为激活配置。 */
export async function activateIndex(activePath, profile, {expected, signal, onProgress} = {}) {
  signal?.throwIfAborted();
  if (expected === undefined) expected = await activeProfileFingerprint(activePath,profile.scope);
  const result = await verifyIndex(profile,{signal,onProgress});
  signal?.throwIfAborted();
  onProgress?.({stage:'publishing',points:result.points});
  await publish(activePath, profile, {expected});
  return result;
}

/** 检查当前已激活集合的标记点与总点数，并再次比对激活文件指纹以防校验期间发生并发切换。 */
async function checkActiveCollection(activePath, current, {signal,onProgress}) {
  onProgress?.({stage:'checking-active'});
  const store = indexStore(current);
  const {points} = await store.checkMarker(signal);
  if (!await store.hasExpectedPoints(points,signal)) throw Error('INDEX_INCOMPLETE');
  const expected = await activeProfileFingerprint(activePath);
  signal?.throwIfAborted();
  if (expected !== profileFingerprint(current)) throw Error('ACTIVE_PROFILE_CHANGED');
  return {outcome:'already-active', collection:current.collection, points};
}

/** 按需构建目标集合（仅当集合不存在时延迟加载构建器），随后校验并原子激活。 */
async function buildAndActivate(activePath, profile, {expected, signal, onProgress, loadBuilder = () => import('./build.mjs')}) {
  onProgress?.({stage:'checking-candidate'});
  const exists = await indexStore(profile).exists(signal);
  if (!exists) {
    const {buildIndex} = await loadBuilder();
    await buildIndex(profile, undefined, {signal,onProgress});
  }
  signal?.throwIfAborted();
  const result = await activateIndex(activePath, profile, {expected, signal, onProgress});
  return {outcome:exists ? 'activated-existing' : 'built-and-activated', ...result};
}

/** 首次引导流程：先恢复未完成发布日志；若已有激活索引则校验复用，否则从初始配置文件构建并激活。 */
export async function bootstrapIndex(activePath, initialPath, {
  signal, loadBuilder, onProgress,
} = {}) {
  signal?.throwIfAborted();
  const {active} = await recover(activePath);
  if (active !== null) {
    return checkActiveCollection(activePath, await readProfile(activePath), {signal,onProgress});
  }
  return buildAndActivate(activePath, await readProfile(initialPath), {expected:null,signal,loadBuilder,onProgress});
}

/** 在已存在激活索引时切换至目标配置：同集合名仅在指纹完全一致时幂等校验，否则拒绝覆盖在用集合。 */
export async function switchIndex(activePath, profile, {signal, loadBuilder, onProgress} = {}) {
  signal?.throwIfAborted();
  const {active} = await recover(activePath);
  if (active === null) throw Error('ACTIVE_PROFILE_REQUIRED');
  const current = await readProfile(activePath);
  const expected = profileFingerprint(current);
  if (profile.collection === current.collection) {
    if (profileFingerprint(profile) !== expected) throw Error('INDEX_COLLECTION_IN_USE');
    return checkActiveCollection(activePath,current,{signal,onProgress});
  }
  return buildAndActivate(activePath, profile, {expected,signal,loadBuilder,onProgress});
}

/** 解析激活文件的规范真实路径（兼容目标尚未创建时的父目录解析与 Windows 大小写不敏感），用于冲突比对。 */
async function activeLocation(path) {
  const absolute = resolve(path);
  const canonical = (target, fallback) => realpath(target).catch(error => {
    if (error?.code !== 'ENOENT') throw error;
    return fallback;
  });
  const parent = await canonical(dirname(absolute),dirname(absolute));
  const target = join(parent,basename(absolute));
  const location = await canonical(target,target);
  return process.platform === 'win32' ? location.toLowerCase() : location;
}

/**
 * 重建群组范围知识索引并激活。
 * 强制群组激活路径与公共激活路径隔离；若配置了 B2.3 审批环境则转交受审批重建通道，否则执行标准群组重建与激活。
 */
export async function rebuildGroupIndex(publicPath, groupPath, profilePath, {signal,onProgress} = {}) {
  signal?.throwIfAborted();
  if (!groupPath) throw Error('GROUP_ACTIVE_PROFILE_REQUIRED');
  if (publicPath) {
    const [publicLocation,groupLocation] = await Promise.all([activeLocation(publicPath),activeLocation(groupPath)]);
    if (publicLocation === groupLocation) throw Error('INDEX_ACTIVE_PROFILE_CONFLICT');
  }
  signal?.throwIfAborted();
  // 存在 B2.3 群组审批文件或权威根目录配置时，改走带审批文件校验与版本留痕的重建实现
  if (process.env.AI_B23_KNOWLEDGE_GROUP_EMBEDDING_APPROVAL_FILE !== undefined ||
      process.env.NEKO_NUXT_B23_AUTHORITY_ROOT !== undefined) {
    const {rebuildApprovedGroup} = await import('./group-document-index.mjs');
    return rebuildApprovedGroup(resolve(profilePath),resolve(groupPath),signal);
  }
  const profile = await readProfile(profilePath,'group');
  const expected = await activeProfileFingerprint(groupPath,'group');
  const {buildIndex} = await import('./build.mjs');
  const result = await buildIndex(profile,undefined,{signal,onProgress});
  await activateIndex(groupPath,profile,{expected,signal,onProgress});
  return result;
}
