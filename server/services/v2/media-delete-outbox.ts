import type { Connection } from 'oracledb';
import { buildPublicUrlForKey, managedPublicUrlToStorageKey } from '~/server/storage';
import { normalizeLocalStorageKey } from '../../storage/local-path';
import { isOrdinaryTarget, ordinaryDeleteKeys } from '../../storage/ordinary-delete-keys';
import { binding, deleteIfOwned, identity, reserveObject, unavailable, type ObjectRole, type ObjectTuple } from '../../storage/ordinary-delete-guard';
import { v2Execute, v2One, v2Rows, type V2DbRecord } from '../../utils/v2';
import { requireFeatureSchema } from '../../database/readiness';
import type { SchemaFeature } from '../../database/schema.mjs';
import mediaRefs from '../../../specifications/requirements/media-delete-references.json';
import { referencedByDirectMessage } from './direct-media-links';

const utc = 'SYS_EXTRACT_UTC(SYSTIMESTAMP)';
const due = "((state='pending' AND next_attempt_at<=" + utc + ") OR (state='claimed' AND lease_until<=" + utc + '))';
const fenced = "media_id=:media AND object_role=:role AND state='claimed' AND lease_epoch=:epoch AND lease_until>" + utc;
const historicalRefs = mediaRefs.checkReferences.replace('FROM n_media_assets asset',
  'FROM (SELECT :media_id media_id,:key storage_key,:url public_url,:url thumbnail_url FROM dual) asset');

const asKey = (x: unknown) => typeof x === 'string' && x.length ? x : null;
function candidates(row: V2DbRecord, owner: number): [ObjectRole,string][] {
  const original = asKey(row.STORAGE_KEY);
  const publicKey = typeof row.PUBLIC_URL === 'string' ? managedPublicUrlToStorageKey(row.PUBLIC_URL) : null;
  const thumb = typeof row.THUMBNAIL_URL === 'string' ? managedPublicUrlToStorageKey(row.THUMBNAIL_URL) : null;
  const medium = asKey(row.MEDIUM_STORAGE_KEY);
  if (!original && !publicKey && !thumb && !medium) {
    // A protected content URL or a missing key cannot prove that there are
    // no owned bytes. Only an explicitly external URL needs no intent.
    if (typeof row.PUBLIC_URL === 'string' && /^https?:\/\//i.test(row.PUBLIC_URL) &&
        !row.BLURHASH && (!row.THUMBNAIL_URL || /^https?:\/\//i.test(String(row.THUMBNAIL_URL)))) return [];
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
  const result: [ObjectRole,string][] = [['original',key]];
  if (thumb && thumb !== key) result.push(['thumb',thumb]);
  if (medium && medium !== key && medium !== thumb) result.push(['medium',medium]);
  if (result.some(([role,k])=>!isOrdinaryTarget(owner,k,role==='original'))) throw unavailable();
  return result;
}

// Called with the asset locked after all reference checks. Every insert and
// the caller's business DELETE share the same transaction/commit.
export async function enqueueOrdinaryDelete(db: Connection, row: V2DbRecord, owner: number, media: number) {
  try {
    await requireFeatureSchema(db,'media-multipart' as SchemaFeature);
    const objects=candidates(row,owner);
    // Complete the reference pass before inserting even the first intent.
    for (const [,key] of objects) {
      if (await stillReferenced(db,media,key,true)) return 'referenced';
    }
    for (const [role,key] of objects) {
      const tuple: ObjectTuple = {...binding(),object_key:key,owner_id:owner,media_id:media,object_role:role};
      const proof = await reserveObject(tuple);
      const count = await v2Execute(db,'INSERT INTO n_media_delete_outbox '+
        '(media_id,object_role,owner_id,store_kind,store_id,object_key,identity_kind,identity_value,state,lease_epoch,next_attempt_at) '+
        "VALUES (:media_id,:object_role,:owner_id,:store_kind,:store_id,:object_key,:identity_kind,:identity_value,'pending',0,"+utc+')',
        {...tuple,...proof},false);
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

async function recoverOne(db: Connection, row: V2DbRecord) {
  const media = Number(row.MEDIA_ID), role = String(row.OBJECT_ROLE) as ObjectRole;
  const previous = Number(row.LEASE_EPOCH), epoch = previous+1;
  if (!Number.isSafeInteger(epoch) || !Number.isSafeInteger(media) || media < 1) throw unavailable();
  const changed = await v2Execute(db,"UPDATE n_media_delete_outbox SET state='claimed',lease_epoch=:epoch,lease_until="+utc+
    "+INTERVAL '1' MINUTE WHERE media_id=:media AND object_role=:role AND lease_epoch=:previous AND "+due,
    {media,role,previous,epoch});
  if (changed !== 1) return;
  const gate = {media,role,epoch};
  const current = await v2One(db,'SELECT * FROM n_media_delete_outbox WHERE '+fenced,gate);
  if (!current) return;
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
      try {
        if (!await stillReferenced(db,media,tuple.object_key)) outcome=await deleteIfOwned(tuple,proof,epoch);
      } catch { outcome='pending'; }
    }
  }
  await v2Execute(db,'UPDATE n_media_delete_outbox SET state=:outcome, lease_until=NULL, next_attempt_at='+utc+
    "+INTERVAL '1' MINUTE WHERE "+fenced,{...gate,outcome});
}

export async function recoverOrdinaryDeletes(db: Connection, media?: number) {
  const rows = await v2Rows(db,'SELECT media_id,object_role,lease_epoch FROM n_media_delete_outbox WHERE '+due+
    (media === undefined ? '' : ' AND media_id=:media')+' ORDER BY next_attempt_at,media_id,object_role FETCH FIRST 50 ROWS ONLY',
    media === undefined ? {} : {media});
  for (const row of rows) await recoverOne(db,row);
}
