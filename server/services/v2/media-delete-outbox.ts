/**
 * 普通媒体资产删除 Outbox（发件箱）与异步回收对账模块。
 * 在删除 `n_media_assets` 记录的同一事务内持久化删除意图及对象所有权指纹（`identity_kind`/`identity_value`），
 * 提交后再通过基于 `lease_epoch` 租约防脑裂机制的回收流程安全清理底层本地/S3 对象，并提供积压统计。
 */
import type { Connection } from 'oracledb';
import { buildPublicUrlForKey, managedPublicUrlToStorageKey } from '~/server/storage';
import { normalizeLocalStorageKey } from '../../storage/local-path';
import { isOrdinaryTarget, ordinaryDeleteKeys } from '../../storage/ordinary-delete-keys';
import { binding, deleteIfOwned, identity, reserveObject, unavailable, type ObjectIdentity, type ObjectRole, type ObjectTuple } from '../../storage/ordinary-delete-guard';
import { v2Execute, v2One, v2Rows, type V2DbRecord } from '../../utils/v2';
import { requireFeatureSchema } from '../../database/readiness';
import type { SchemaFeature } from '../../database/schema.mjs';
import mediaRefs from '../../../specifications/requirements/media-delete-references.json';
import { referencedByDirectMessage } from './direct-media-links';

// Oracle UTC 当前时间表达式、到期可抢占任务条件及租约纪元围栏（fencing）条件。
const utc = 'SYS_EXTRACT_UTC(SYSTIMESTAMP)';
const due = "((state='pending' AND next_attempt_at<=" + utc + ") OR (state='claimed' AND lease_until<=" + utc + '))';
const fenced = "media_id=:media AND object_role=:role AND state='claimed' AND lease_epoch=:epoch AND lease_until>" + utc;
// 复用媒体引用规范 SQL，将驱动源替换为绑定了当前候选键/URL 的单行 dual 视图，以便对原图或衍生图分别校验。
const historicalRefs = mediaRefs.checkReferences.replace('FROM n_media_assets asset',
  'FROM (SELECT :media_id media_id,:key storage_key,:url public_url,:url thumbnail_url FROM dual) asset');

/** 将未知列值归一化为非空字符串键，空值或非字符串返回 null。 */
const asKey = (x: unknown) => typeof x === 'string' && x.length ? x : null;

/**
 * 解析媒体资产中的 URL 字段，区分当前托管对象键、历史源站别名候选键与纯外部链接。
 * 历史别名 URL 会剥离查询串和片段，且严禁包含内嵌账号密码凭证。
 */
function mediaUrl(value: unknown): {key: string | null; historicalUrl?: string; external?: boolean} {
  const url = asKey(value)?.trim();
  if (!url) return {key:null};
  const key = managedPublicUrlToStorageKey(url);
  if (key) return {key};
  if (!/^https?:\/\//i.test(url)) return {key:null};
  const parsed = new URL(url);
  const alias = /^\/(?:storage|uploads|upload)\/(.*)$/.exec(parsed.pathname);
  if (!alias) return {key:null, external:true};
  if (!alias[1] || parsed.username || parsed.password) throw unavailable();
  // An old origin using a known alias supplies a candidate, not proof.
  // Query strings, fragments and credentials never reach the guard.
  return {key:alias[1], historicalUrl:parsed.origin+parsed.pathname};
}

/** 待入队删除的单个存储对象描述（含角色、规范键及可选历史源站 URL）。 */
type DeleteCandidate = {role: ObjectRole; key: string; historicalUrl?: string};

/**
 * 从已加锁的媒体资产行中提取并验证所有归属对象（原图、缩略图、中图）。
 * 严格校验访问域路径前缀、排除 b13 分片上传命名空间、复核衍生图归属约束；
 * 仅当明确为纯外部链接且无衍生数据时返回空列表，其余异常形态一律按不可用中止以防误删。
 */
function candidates(row: V2DbRecord, owner: number): DeleteCandidate[] {
  const original = asKey(row.STORAGE_KEY);
  const publicUrl = mediaUrl(row.PUBLIC_URL);
  const thumbUrl = mediaUrl(row.THUMBNAIL_URL);
  const publicKey = publicUrl.key;
  const thumb = thumbUrl.key;
  const medium = asKey(row.MEDIUM_STORAGE_KEY);
  if (!original && !publicKey && !thumb && !medium) {
    // A protected content URL or a missing key cannot prove that there are
    // no owned bytes. Only an explicitly external URL needs no intent.
    if (publicUrl.external && !row.BLURHASH && (!row.THUMBNAIL_URL || thumbUrl.external)) return [];
    throw unavailable();
  }
  const key = original ?? publicKey;
  if (!key || (publicKey && publicKey !== key) || normalizeLocalStorageKey(key) !== key) throw unavailable();
  const scope = String(row.ACCESS_SCOPE ?? 'public');
  const privateScope = scope === 'post' || scope === 'chat';
  // 私密域只允许 `private/<scope>/` 且不允许公开衍生图；公开域限定在 `posts/` 或 `avatars/` 下。
  if (privateScope ? (!key.startsWith('private/'+scope+'/') || !!thumb || !!medium) :
      (scope !== 'public' || !/^(posts|avatars)\//.test(key))) throw unavailable();
  // 分片上传（b13）对象走独立的 multipart 删除路径，不得进入普通 Outbox。
  if (/^(posts|private\/(?:chat|post))\/b13\//.test(key)) throw unavailable();
  if (medium || row.BLURHASH) {
    if (!ordinaryDeleteKeys(owner,scope,key,thumb,medium)) throw unavailable();
  }
  const result: DeleteCandidate[] = [{role:'original',key,historicalUrl:publicUrl.historicalUrl}];
  if (thumb) result.push({role:'thumb',key:thumb,historicalUrl:thumbUrl.historicalUrl});
  if (medium) result.push({role:'medium',key:medium});
  // 二次校验每个对象键满足当前 owner 对应的普通删除目标命名规则。
  if (result.some(({role,key})=>!isOrdinaryTarget(owner,key,role==='original'))) throw unavailable();
  return result;
}

// Called with the asset locked after all reference checks. Every insert and
// the caller's business DELETE share the same transaction/commit.
/**
 * 在调用方已对 `n_media_assets` 加行锁的事务中，为普通媒体资产的所有归属对象写入删除意图。
 * 写库前先完成全量引用复核与存储层所有权指纹预留（`reserveObject`），发现任何存活引用返回 `'referenced'`；
 * 全部入队成功返回 `'queued'`（不提交事务，与上层业务删除原子提交）。
 */
export async function enqueueOrdinaryDelete(db: Connection, row: V2DbRecord, owner: number, media: number) {
  try {
    await requireFeatureSchema(db,'media-multipart' as SchemaFeature);
    const objects=candidates(row,owner);
    // Complete the reference pass before inserting even the first intent.
    for (const {key} of objects) {
      if (await stillReferenced(db,media,key,true)) return 'referenced';
    }
    if (!objects.length) return 'queued';
    const store = binding();
    // 按 object_key 去重并校验同一键的多个角色（如原图与缩略图指向同键）返回的指纹证明必须一致。
    const reservations = new Map<string,ObjectTuple & ObjectIdentity>();
    for (const {role,key,historicalUrl} of objects) {
      const tuple: ObjectTuple = {...store,object_key:key,owner_id:owner,media_id:media,object_role:role};
      const proof = await reserveObject(tuple,historicalUrl);
      const sameKey = reservations.get(key);
      if (sameKey) {
        if (sameKey.identity_kind !== proof.identity_kind || sameKey.identity_value !== proof.identity_value)
          throw unavailable();
      } else {
        reservations.set(key,{...tuple,...proof});
      }
    }
    for (const reservation of reservations.values()) {
      const count = await v2Execute(db,'INSERT INTO n_media_delete_outbox '+
        '(media_id,object_role,owner_id,store_kind,store_id,object_key,identity_kind,identity_value,state,lease_epoch,next_attempt_at) '+
        "VALUES (:media_id,:object_role,:owner_id,:store_kind,:store_id,:object_key,:identity_kind,:identity_value,'pending',0,"+utc+')',
        reservation,false);
      if (count !== 1) throw unavailable();
    }
    return 'queued';
  } catch { throw unavailable(); }
}

/**
 * 检查目标存储键及其托管/历史别名 URL 是否仍被业务数据引用。
 * `lockedAssetPresent = true`（入队前）排除当前待删媒体行本身；`false`（异步回收期）要求连同行本身也已不存在。
 */
async function stillReferenced(db: Connection, media: number, key: string, lockedAssetPresent=false) {
  const url = buildPublicUrlForKey(key);
  const predicate=lockedAssetPresent ? 'media_id<>:media AND (' : 'media_id=:media OR (';
  const live = await v2One(db,'SELECT 1 FROM n_media_assets WHERE '+predicate+"storage_key=:key OR medium_storage_key=:key "+
    "OR public_url=:url OR thumbnail_url=:url OR REGEXP_REPLACE(TRIM(public_url),'^https?://[^/]+|[?#].*$','',1,0,'i') "+
    "IN ('/storage/'||:key,'/uploads/'||:key,'/upload/'||:key) OR REGEXP_REPLACE(TRIM(thumbnail_url),'^https?://[^/]+|[?#].*$','',1,0,'i') "+
    "IN ('/storage/'||:key,'/uploads/'||:key,'/upload/'||:key)) FETCH FIRST 1 ROW ONLY",{media,key,url});
  return !!live || !!await v2One(db,historicalRefs,{media_id:media,key,url}) || await referencedByDirectMessage(db,media);
}

/**
 * 执行单条 Outbox 删除意图的抢占与回收：
 * 1. 通过 CAS 递增 `lease_epoch` 抢占 1 分钟租约；
 * 2. 在围栏条件内复核存储命名空间绑定、对象指纹、普通目标规则及二次引用检查；
 * 3. 调用 `deleteIfOwned` 执行受所有权守卫保护的物理删除，并根据结果写回 `done` / `held` / `pending`。
 */
async function recoverOne(db: Connection, row: V2DbRecord) {
  const media = Number(row.MEDIA_ID), role = String(row.OBJECT_ROLE) as ObjectRole;
  const previous = Number(row.LEASE_EPOCH), epoch = previous+1;
  if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(media) || media < 1) throw unavailable();
  // 乐观锁抢占租约：仅当行处于到期状态且 lease_epoch 未被其他 worker 推进时才成功。
  const changed = await v2Execute(db,"UPDATE n_media_delete_outbox SET state='claimed',lease_epoch=:epoch,lease_until="+utc+
    "+INTERVAL '1' MINUTE WHERE media_id=:media AND object_role=:role AND lease_epoch=:previous AND "+due,
    {media,role,previous,epoch});
  if (changed !== 1) return;
  const gate = {media,role,epoch};
  const current = await v2One(db,'SELECT * FROM n_media_delete_outbox WHERE '+fenced,gate);
  if (!current) return;
  // 默认结果置为 `held`（保留证据暂停自动删除），仅当证明完备且确认无引用时才推进删除。
  let outcome: 'pending'|'held'|'done' = 'held';
  const kind = current.STORE_KIND;
  if ((kind === 's3' || kind === 'local') && ['original','thumb','medium'].includes(role)) {
    const tuple: ObjectTuple = {store_kind:kind,store_id:String(current.STORE_ID),object_key:String(current.OBJECT_KEY),
      owner_id:Number(current.OWNER_ID),media_id:media,object_role:role};
    const proof = identity(kind,current.IDENTITY_KIND,current.IDENTITY_VALUE);
    let configured: ReturnType<typeof binding> | undefined;
    try { configured=binding(); } catch { /* retain evidence when the namespace is unknown */ }
    if (proof && isOrdinaryTarget(tuple.owner_id,tuple.object_key,role==='original') &&
        configured?.store_kind===kind && configured.store_id===tuple.store_id) {
      // 删除期间遇瞬态 IO/网络失败退回 pending 等待下个周期重试。
      try {
        if (!await stillReferenced(db,media,tuple.object_key)) outcome=await deleteIfOwned(tuple,proof,epoch);
      } catch { outcome='pending'; }
    }
  }
  // 带围栏条件写回最终状态，确保租约已过期被接管时不会覆盖新 worker 的进展。
  await v2Execute(db,'UPDATE n_media_delete_outbox SET state=:outcome, lease_until=NULL, next_attempt_at='+utc+
    "+INTERVAL '1' MINUTE WHERE "+fenced,{...gate,outcome});
}

/** 扫描并回收最多 50 条已到期（待处理或租约超时）的普通媒体删除任务，支持按 `media` ID 定向触发。 */
export async function recoverOrdinaryDeletes(db: Connection, media?: number) {
  const rows = await v2Rows(db,'SELECT media_id,object_role,lease_epoch FROM n_media_delete_outbox WHERE '+due+
    (media === undefined ? '' : ' AND media_id=:media')+' ORDER BY next_attempt_at,media_id,object_role FETCH FIRST 50 ROWS ONLY',
    media === undefined ? {} : {media});
  for (const row of rows) await recoverOne(db,row);
}

/** 统计 Outbox 中未完成删除意图（`pending`/`claimed`/`held`）的按状态分布计数，供监控告警与对账检查。 */
export async function ordinaryDeleteBacklog(db: Connection) {
  const rows = await v2Rows(db,`SELECT state, COUNT(*) AS object_count FROM n_media_delete_outbox
    WHERE state IN ('pending','claimed','held') GROUP BY state`);
  const counts = {pending:0, claimed:0, held:0};
  for (const row of rows) {
    const state = row.STATE;
    const count = Number(row.OBJECT_COUNT);
    if ((state !== 'pending' && state !== 'claimed' && state !== 'held') ||
        !Number.isSafeInteger(count) || count < 0) throw unavailable();
    counts[state] = count;
  }
  return counts;
}
