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

const utc = 'SYS_EXTRACT_UTC(SYSTIMESTAMP)';
const due = "((state='pending' AND next_attempt_at<=" + utc + ") OR (state='claimed' AND lease_until<=" + utc + '))';
const namespace = 'store_kind=:store_kind AND store_id=:store_id AND ';
const fenced = namespace + "media_id=:media AND object_role=:role AND state='claimed' AND lease_epoch=:epoch AND lease_until>" + utc;
const historicalRefs = mediaRefs.checkReferences.replace('FROM n_media_assets asset',
  'FROM (SELECT :media_id media_id,:key storage_key,:url public_url,:url thumbnail_url FROM dual) asset');

const asKey = (x: unknown) => typeof x === 'string' && x.length ? x : null;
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

type DeleteCandidate = {role: ObjectRole; key: string; historicalUrl?: string};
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
  if (privateScope ? (!key.startsWith('private/'+scope+'/') || !!thumb || !!medium) :
      (scope !== 'public' || !/^(posts|avatars)\//.test(key))) throw unavailable();
  if (/^(posts|private\/(?:chat|post))\/b13\//.test(key)) throw unavailable();
  if (medium || row.BLURHASH) {
    if (!ordinaryDeleteKeys(owner,scope,key,thumb,medium)) throw unavailable();
  }
  const result: DeleteCandidate[] = [{role:'original',key,historicalUrl:publicUrl.historicalUrl}];
  if (thumb) result.push({role:'thumb',key:thumb,historicalUrl:thumbUrl.historicalUrl});
  if (medium) result.push({role:'medium',key:medium});
  if (result.some(({role,key})=>!isOrdinaryTarget(owner,key,role==='original'))) throw unavailable();
  return result;
}

// Called with the asset locked after all reference checks. Every insert and
// the caller's business DELETE share the same transaction/commit.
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

async function stillReferenced(db: Connection, media: number, key: string, lockedAssetPresent=false) {
  const url = buildPublicUrlForKey(key);
  const predicate=lockedAssetPresent ? 'media_id<>:media AND (' : 'media_id=:media OR (';
  const live = await v2One(db,'SELECT 1 FROM n_media_assets WHERE '+predicate+"storage_key=:key OR medium_storage_key=:key "+
    "OR public_url=:url OR thumbnail_url=:url OR REGEXP_REPLACE(TRIM(public_url),'^https?://[^/]+|[?#].*$','',1,0,'i') "+
    "IN ('/storage/'||:key,'/uploads/'||:key,'/upload/'||:key) OR REGEXP_REPLACE(TRIM(thumbnail_url),'^https?://[^/]+|[?#].*$','',1,0,'i') "+
    "IN ('/storage/'||:key,'/uploads/'||:key,'/upload/'||:key)) FETCH FIRST 1 ROW ONLY",{media,key,url});
  return !!live || !!await v2One(db,historicalRefs,{media_id:media,key,url}) || await referencedByDirectMessage(db,media);
}

async function recoverOne(db: Connection, row: V2DbRecord, store: ReturnType<typeof binding>) {
  const media = Number(row.MEDIA_ID), role = String(row.OBJECT_ROLE) as ObjectRole;
  const previous = Number(row.LEASE_EPOCH), epoch = previous+1;
  if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(media) || media < 1) throw unavailable();
  const changed = await v2Execute(db,"UPDATE n_media_delete_outbox SET state='claimed',lease_epoch=:epoch,lease_until="+utc+
    "+INTERVAL '1' MINUTE WHERE media_id=:media AND object_role=:role AND lease_epoch=:previous AND "+namespace+due,
    {...store,media,role,previous,epoch});
  if (changed !== 1) return;
  const gate = {...store,media,role,epoch};
  const current = await v2One(db,'SELECT * FROM n_media_delete_outbox WHERE '+fenced,gate);
  if (!current) return;
  let outcome: 'pending'|'held'|'done' = 'held';
  const kind = current.STORE_KIND;
  if ((kind === 's3' || kind === 'local') && ['original','thumb','medium'].includes(role)) {
    const tuple: ObjectTuple = {store_kind:kind,store_id:String(current.STORE_ID),object_key:String(current.OBJECT_KEY),
      owner_id:Number(current.OWNER_ID),media_id:media,object_role:role};
    const proof = identity(kind,current.IDENTITY_KIND,current.IDENTITY_VALUE);
    if (proof && isOrdinaryTarget(tuple.owner_id,tuple.object_key,role==='original') &&
        store.store_kind===kind && store.store_id===tuple.store_id) {
      try {
        if (!await stillReferenced(db,media,tuple.object_key)) outcome=await deleteIfOwned(tuple,proof,epoch);
      } catch { outcome='pending'; }
    }
  }
  await v2Execute(db,'UPDATE n_media_delete_outbox SET state=:outcome, lease_until=NULL, next_attempt_at='+utc+
    "+INTERVAL '1' MINUTE WHERE "+fenced,{...gate,outcome});
}

export async function recoverOrdinaryDeletes(db: Connection, media?: number) {
  const store = binding();
  const rows = await v2Rows(db,'SELECT media_id,object_role,lease_epoch FROM n_media_delete_outbox WHERE '+namespace+due+
    (media === undefined ? '' : ' AND media_id=:media')+' ORDER BY next_attempt_at,media_id,object_role FETCH FIRST 50 ROWS ONLY',
    media === undefined ? store : {...store,media});
  for (const row of rows) await recoverOne(db,row,store);
}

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
