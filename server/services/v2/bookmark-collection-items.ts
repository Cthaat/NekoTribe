import { getQuery, setResponseHeader, type H3Event } from 'h3';
import type oracledb from 'oracledb';
import { readFeatureSchemaChecks, requireFeatureSchema } from '~/server/database/readiness';
import type { SchemaFeature } from '~/server/database/schema.mjs';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2Auth, v2BadRequest, v2Execute, v2NotFound, v2Ok, v2One } from '~/server/utils/v2';
import { bookmarkCollectionSql } from './bookmark-collection-sql';
import { inBookmarkTransaction, lockBookmarkOwner, parsePositiveSafeId, requireBookmarkCollectionWrites } from './bookmark-collections';
import { v2RequireInteractionVisibility } from './post-interaction-access';

const feature = 'bookmark-collections' as SchemaFeature;
type CollectionFilter = number | 'unassigned';

const ensureBookmark = `
  INSERT INTO n_post_bookmarks (post_id,user_id)
  SELECT :post_id,:user_id FROM dual
  WHERE fn_can_view_post(:user_id,:post_id)=1
    AND NOT EXISTS (
      SELECT 1 FROM n_post_bookmarks WHERE post_id=:post_id AND user_id=:user_id
    )`;
const deleteBookmark = `
  DELETE FROM n_post_bookmarks WHERE post_id=:post_id AND user_id=:user_id
    AND fn_can_view_post(:user_id,:post_id)=1`;
const deletePostMappings = `
  DELETE FROM n_bookmark_collection_items WHERE post_id=:post_id AND owner_id=:user_id`;
const insertMapping = `
  INSERT INTO n_bookmark_collection_items (collection_id,post_id,owner_id,added_at)
  SELECT :collection_id,:post_id,:user_id,SYS_EXTRACT_UTC(SYSTIMESTAMP) FROM dual
  WHERE EXISTS (
    SELECT 1 FROM n_post_bookmarks WHERE post_id=:post_id AND user_id=:user_id
  ) AND NOT EXISTS (
    SELECT 1 FROM n_bookmark_collection_items WHERE collection_id=:collection_id AND post_id=:post_id
  )`;
const deleteMapping = `
  DELETE FROM n_bookmark_collection_items
  WHERE collection_id=:collection_id AND post_id=:post_id AND owner_id=:user_id`;
const touchCollection = `
  UPDATE n_bookmark_collections SET updated_at=SYS_EXTRACT_UTC(SYSTIMESTAMP)
  WHERE collection_id=:collection_id AND owner_id=:user_id`;

const t28ObjectNames = [
  'N_BOOKMARK_COLLECTIONS', 'N_BOOKMARK_COLLECTION_ITEMS', 'SEQ_BOOKMARK_COLLECTION_ID',
  'IDX_BM_COLL_OWNER', 'IDX_BM_ITEM_OWNER_POST'
];

async function bookmarkDeleteUsesMappings(connection:oracledb.Connection): Promise<boolean> {
  try {
    const checks=await readFeatureSchemaChecks(connection,feature);
    if (checks.length !== t28ObjectNames.length) return v2ServiceUnavailable();
    if (checks.every(step=>step.status==='ready')) return true;
    if (!checks.every(step=>step.status==='missing' && !step.recorded)) return v2ServiceUnavailable();

    const namespace = await v2One(connection,
      "SELECT USER AS user_name, SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS schema_name FROM dual");
    if (!namespace?.USER_NAME || namespace.USER_NAME !== namespace.SCHEMA_NAME) return v2ServiceUnavailable();

    // Table and index checks alone miss a view or synonym using the name.
    const placeholders=t28ObjectNames.map((_, index)=>':object'+index).join(',');
    const binds=Object.fromEntries(t28ObjectNames.map((name,index)=>['object'+index,name]));
    const replacement=await v2One(connection,`SELECT name FROM (
      SELECT object_name AS name FROM user_objects WHERE object_name IN (${placeholders})
      UNION ALL SELECT synonym_name AS name FROM all_synonyms
      WHERE owner='PUBLIC' AND synonym_name IN (${placeholders})
    ) WHERE ROWNUM=1`,binds);
    if (replacement) return v2ServiceUnavailable();
    return false;
  } catch {
    return v2ServiceUnavailable();
  }
}

export async function bookmarkCollectionFilter(
  event: H3Event, connection: oracledb.Connection, userId: number
): Promise<{ clause: string; binds: Record<string, number> } | null> {
  const raw=getQuery(event).collection_id;
  if (raw===undefined) return null;
  if (typeof raw!=='string' || raw.length===0) v2BadRequest('collection_id 参数错误');
  const filter:CollectionFilter=raw==='unassigned' ? raw : parsePositiveSafeId(raw,'collection_id');
  await requireFeatureSchema(connection,feature);
  if (filter!=='unassigned' && !await v2One(connection,bookmarkCollectionSql.existsOwned,{
    collection_id:filter,user_id:userId
  })) v2NotFound('收藏夹不存在');

  const membership= `SELECT 1 FROM n_bookmark_collection_items i
    JOIN n_bookmark_collections c ON c.collection_id=i.collection_id AND c.owner_id=i.owner_id
    WHERE i.post_id=v.post_id AND i.owner_id=:viewer_id`;
  if (filter==='unassigned') return {clause:`AND NOT EXISTS (${membership})`,binds:{}};
  return {clause:`AND EXISTS (${membership} AND c.collection_id=:collection_id)`,
    binds:{collection_id:filter}};
}

export async function writeCollectionAwareBookmark(
  connection:oracledb.Connection,userId:number,postId:number,bookmarked:boolean
) {
  const binds={post_id:postId,user_id:userId};
  await inBookmarkTransaction(connection,async()=>{
    await lockBookmarkOwner(connection,userId);
    await v2RequireInteractionVisibility(connection,userId,postId);
    if (bookmarked) {
      await v2Execute(connection,ensureBookmark,binds,false);
    } else {
      if (await bookmarkDeleteUsesMappings(connection)) {
        await v2Execute(connection,deletePostMappings,binds,false);
      }
      await v2Execute(connection,deleteBookmark,binds,false);
    }
    // Keep visible no-op success and roll back both tables if visibility
    // changes before the commit.
    await v2RequireInteractionVisibility(connection,userId,postId);
  });
  return v2Ok({post_id:postId,is_bookmarked:bookmarked});
}

export async function v2WriteBookmarkCollectionItem(
  event:H3Event,connection:oracledb.Connection,postId:number,collectionId:number,add:boolean
) {
  setResponseHeader(event,'Cache-Control','private, no-store');
  const {userId}=v2Auth(event);
  await requireFeatureSchema(connection,feature);
  requireBookmarkCollectionWrites();
  const owner={collection_id:collectionId,user_id:userId};
  const target={...owner,post_id:postId};
  await inBookmarkTransaction(connection,async()=>{
    await lockBookmarkOwner(connection,userId);
    if (!await v2One(connection,bookmarkCollectionSql.lockOwned,owner)) v2NotFound('收藏夹不存在');
    if (!add) {
      if (await v2Execute(connection,deleteMapping,target,false)>0) {
        await v2Execute(connection,touchCollection,owner,false);
      }
      return;
    }
    await v2RequireInteractionVisibility(connection,userId,postId);
    const primary={post_id:postId,user_id:userId};
    await v2Execute(connection,ensureBookmark,primary,false);
    const inserted=await v2Execute(connection,insertMapping,target,false);
    if (inserted>0) await v2Execute(connection,touchCollection,owner,false);
    if (!await v2One(connection,
      'SELECT 1 FROM n_post_bookmarks WHERE post_id=:post_id AND user_id=:user_id',primary)) {
      await v2RequireInteractionVisibility(connection,userId,postId);
      v2ServiceUnavailable();
    }
    await v2RequireInteractionVisibility(connection,userId,postId);
  });
  return add
    ? v2Ok({post_id:postId,collection_id:collectionId,in_collection:true,is_bookmarked:true},
      'post added to bookmark collection')
    : v2Ok({post_id:postId,collection_id:collectionId,in_collection:false},
      'post removed from bookmark collection');
}
