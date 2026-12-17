/**
 * 知识库索引激活文件与托管同步集合账本的生命周期管理模块。
 * 利用目录互斥锁、临时文件原子替换与发布日志（.publication.json）实现崩溃可恢复的索引切换，
 * 并提供中断恢复（recover）、历史集合回滚定位（rollbackTarget）及按保留策略安全清理旧集合（prune）。
 */
import {randomUUID} from 'node:crypto';
import {mkdir,readFile,rename,rm,rmdir,writeFile} from 'node:fs/promises';
import {parseProfile,profileFingerprint,readProfile} from './config.mjs';
import {indexStore} from './qdrant.mjs';

// 仅 sync 自动创建的集合受账本托管；限制状态文件最大 4MB 防异常膨胀
const managedName = /^neko_knowledge_sync_[0-9a-f]{32}$/;
const day = 86400000;
const maxLifecycleBytes = 4*1024*1024;

/** 以 0600 权限独占写入临时文件后再原子 rename 替换目标 JSON，确保并发读取不会看到半写文件。 */
export async function writeJson(path, value) {
  const staged = `${path}.${randomUUID()}.new`;
  const content = `${JSON.stringify(value,null,2)}\n`;
  if (Buffer.byteLength(content) > maxLifecycleBytes) throw Error('COLLECTION_STATE_TOO_LARGE');
  await writeFile(staged,content,{flag:'wx',mode:0o600});
  try { await rename(staged,path); }
  finally { await rm(staged,{force:true}); }
}

/** 通过原子创建 `<activePath>.lock` 目录实现跨进程激活互斥锁，并在执行结束时可靠释放。 */
export async function withActivationLock(activePath, action) {
  if (!activePath) throw Error('ACTIVE_PROFILE_REQUIRED');
  const lock = `${activePath}.lock`;
  try { await mkdir(lock); }
  catch (error) {
    if (error?.code === 'EEXIST') throw Error('ACTIVATION_LOCKED');
    throw error;
  }
  try { return await action(); }
  finally { await rmdir(lock); }
}

// 托管集合账本与两阶段发布日志的伴生文件路径
const ledgerPath = activePath => `${activePath}.collections.json`;
const publicationPath = activePath => `${activePath}.publication.json`;

/** 读取可选文件，仅在文件不存在（ENOENT）时返回 undefined。 */
async function readOptional(path, reader) {
  try { return await reader(path); }
  catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
}

/** 读取并按大小上限与严格 UTF-8 规则解析生命周期 JSON 状态文件。 */
async function readLifecycleJson(path) {
  const file = await readFile(path);
  if (file.length > maxLifecycleBytes) throw Error('COLLECTION_STATE_TOO_LARGE');
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(file));
}

/** 校验同步集合账本结构：所有条目必须为唯一的托管同步集合名且 retiredAt 合法。 */
function validateLedger(ledger) {
  if (ledger?.version !== 1 || !Array.isArray(ledger.collections)) throw Error('COLLECTION_LEDGER_INVALID');
  const seen = new Set();
  for (const entry of ledger.collections) {
    const profile = parseProfile(entry?.profile);
    if (!managedName.test(profile.collection) || seen.has(profile.collection) ||
        (entry.retiredAt !== null && (!Number.isSafeInteger(entry.retiredAt) || entry.retiredAt < 1))) throw Error('COLLECTION_LEDGER_INVALID');
    seen.add(profile.collection);
    entry.profile = profile;
  }
  return ledger;
}

/** 读取并校验托管集合账本；首次尚无账本时返回空账本骨架。 */
async function readLedger(activePath) {
  const ledger = await readOptional(ledgerPath(activePath), readLifecycleJson);
  return ledger === undefined ? {version:1,collections:[]} : validateLedger(ledger);
}

const fingerprintOf = profile => profile === undefined ? null : profileFingerprint(profile);

/** 读取当前激活配置文件的指纹（文件不存在时返回 null），供后续发布做乐观锁比对。 */
export async function activeProfileFingerprint(activePath, scope) {
  if (!activePath) throw Error('ACTIVE_PROFILE_REQUIRED');
  return fingerprintOf(await readOptional(activePath, path => readProfile(path,scope)));
}

/**
 * 结清上次可能因进程崩溃遗留的发布日志：
 * 若当前激活文件已是新指纹则补写账本并删除日志（committed）；
 * 若仍为旧指纹则直接清理日志（discarded）；两者均不匹配则抛出 PUBLICATION_CONFLICT。
 */
async function reconcilePublication(activePath, current) {
  const path = publicationPath(activePath);
  const pending = await readOptional(path, readLifecycleJson);
  if (pending === undefined) return 'none';
  const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  if (pending?.version !== 1 || !hash(pending.next) ||
      (pending.previous !== null && !hash(pending.previous)) ||
      pending.previous === pending.next) throw Error('PUBLICATION_INVALID');

  const ledger = validateLedger(pending.ledger);
  const active = fingerprintOf(current);
  if (active !== pending.next && active !== pending.previous) throw Error('PUBLICATION_CONFLICT');
  if (active === pending.next) await writeJson(ledgerPath(activePath),ledger);
  await rm(path);
  return active === pending.next ? 'committed' : 'discarded';
}

/** 在互斥锁内检查并恢复中断的发布日志，返回当前生效集合名与恢复结果。 */
export async function recover(activePath) {
  return withActivationLock(activePath, async () => {
    const current = await readOptional(activePath, readProfile);
    const publication = await reconcilePublication(activePath,current);
    return {active:current?.collection ?? null,publication};
  });
}

/**
 * 原子发布新的激活配置文件并同步更新托管集合账本。
 * 当账本发生变化且配置指纹变更时，采用“先落发布日志 → 替换激活文件 → 结清日志落盘账本”的两阶段协议，
 * 避免切换瞬间崩溃导致激活文件与账本状态不一致。
 */
export async function publish(activePath, profile, {expected,managed=false} = {}) {
  return withActivationLock(activePath, async ()=>{
    const current = await readOptional(activePath, path => readProfile(path,profile.scope));
    await reconcilePublication(activePath,current);
    const previousFingerprint = fingerprintOf(current);
    if (expected !== undefined && previousFingerprint !== expected) throw Error('ACTIVE_PROFILE_CHANGED');
    // Pruning uses this same lock. Confirm the target survived the earlier verification.
    await indexStore(profile).checkMarker();

    const ledger = await readLedger(activePath);
    const previous = ledger.collections.find(entry=>entry.profile.collection === current?.collection);
    const next = ledger.collections.find(entry=>entry.profile.collection === profile.collection);
    if (previous && profileFingerprint(previous.profile) !== profileFingerprint(current)) throw Error('COLLECTION_LEDGER_INVALID');
    if (next && profileFingerprint(next.profile) !== profileFingerprint(profile)) throw Error('COLLECTION_LEDGER_INVALID');
    // 切换集合时为旧托管集合打上退役时间戳，并将目标集合重新标记为在用（retiredAt=null）
    if (previous && previous !== next) previous.retiredAt = Date.now();
    if (next) next.retiredAt = null;
    if (managed && !next) {
      if (!managedName.test(profile.collection)) throw Error('COLLECTION_LEDGER_INVALID');
      ledger.collections.push({profile,retiredAt:null});
    }
    const nextFingerprint = profileFingerprint(profile);
    const ledgerChanged = previous || next || managed;
    if (ledgerChanged && previousFingerprint !== nextFingerprint) {
      await writeJson(publicationPath(activePath),{
        version:1,previous:previousFingerprint,next:nextFingerprint,ledger,
      });
      await writeJson(activePath,profile);
      await reconcilePublication(activePath,await readProfile(activePath));
      return;
    }
    if (ledgerChanged) await writeJson(ledgerPath(activePath),ledger);
    await writeJson(activePath,profile);
  });
}

/** 在锁内从托管账本定位可回滚的历史集合配置，并附带当前激活指纹供调用方防并发覆盖。 */
export async function rollbackTarget(activePath, collection) {
  return withActivationLock(activePath, async () => {
    const current = await readOptional(activePath, readProfile);
    await reconcilePublication(activePath,current);
    const {collections} = await readLedger(activePath);
    const profile = collections.find(entry=>entry.profile.collection === collection)?.profile;
    if (!profile) throw Error('RETAINED_COLLECTION_NOT_FOUND');
    return {profile,expected:fingerprintOf(current)};
  });
}

/**
 * 裁剪已退役的托管同步集合：始终保留当前激活集合以及最近 keep 个已退役集合，
 * 仅筛选退役时间早于 retentionDays 天前的条目；apply=true 时逐个删除 Qdrant 集合并即时持久化账本。
 */
export async function prune(activePath, apply, {signal} = {}) {
  const days = Number(process.env.AI_INDEX_RETENTION_DAYS ?? 7);
  const keep = Number(process.env.AI_INDEX_KEEP_RETIRED ?? 2);
  if (!Number.isInteger(days) || days < 1 || days > 365 || !Number.isInteger(keep) || keep < 1 || keep > 100) throw Error('INVALID_RETENTION');
  return withActivationLock(activePath, async ()=>{
    const active = await readProfile(activePath);
    await reconcilePublication(activePath,active);
    const ledger = await readLedger(activePath);
    const cutoff = Date.now()-days*day;
    const retired = ledger.collections.filter(entry=>entry.retiredAt !== null && entry.profile.collection !== active.collection);
    // 按退役时间倒序排列，跳过最新 keep 份后再筛选超过保留期的待删除集合
    retired.sort((a,b)=>b.retiredAt-a.retiredAt);
    const eligible = retired.slice(keep).filter(entry=>entry.retiredAt <= cutoff);
    const removed = [];
    const skipped = [];
    if (apply) {
      for (const entry of eligible) {
        if (signal?.aborted) break;
        const collection = entry.profile.collection;
        // The ledger proves this collection was owned by the synchronizer. Qdrant verifies its marker.
        const code = await indexStore(entry.profile).removeRetired();
        if (code) {
          skipped.push({collection,code});
          continue;
        }
        removed.push(collection);
        ledger.collections = ledger.collections.filter(item=>item !== entry);
        await writeJson(ledgerPath(activePath),ledger);
      }
    }
    return {active:active.collection,eligible:eligible.map(entry=>entry.profile.collection),removed,skipped};
  });
}
