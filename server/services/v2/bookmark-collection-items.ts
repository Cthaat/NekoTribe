/**
 * 收藏夹条目关联与收藏联动服务（v2）。
 * 负责收藏列表按收藏夹过滤（含 `unassigned` 未分组过滤）、帖子收藏/取消收藏时同步清理收藏夹映射，
 * 以及向收藏夹添加/移除帖子条目。
 * 与 `bookmark-collections.ts` 共享用户级悲观锁、显式事务与写开关，确保主收藏表与映射表状态一致。
 */
import { getQuery, setResponseHeader, type H3Event } from 'h3';
import type oracledb from 'oracledb';
import { readFeatureSchemaChecks, requireFeatureSchema } from '~/server/database/readiness';
import type { SchemaFeature } from '~/server/database/schema.mjs';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2Auth, v2BadRequest, v2Execute, v2NotFound, v2Ok, v2One } from '~/server/utils/v2';
import { bookmarkCollectionSql } from './bookmark-collection-sql';
import { inBookmarkTransaction, lockBookmarkOwner, parsePositiveSafeId, requireBookmarkCollectionWrites } from './bookmark-collections';
import { v2RequireInteractionVisibility } from './post-interaction-access';

/** 收藏夹特性在 Schema 就绪检查中的标识。 */
const feature = 'bookmark-collections' as SchemaFeature;
/** 收藏列表按收藏夹过滤时的目标类型：具体收藏夹 ID 或未归类标识。 */
type CollectionFilter = number | 'unassigned';

// 幂等插入主收藏记录，同时在 SQL 层复核帖子对当前用户可见
const ensureBookmark = `
  INSERT INTO n_post_bookmarks (post_id,user_id)
  SELECT :post_id,:user_id FROM dual
  WHERE fn_can_view_post(:user_id,:post_id)=1
    AND NOT EXISTS (
      SELECT 1 FROM n_post_bookmarks WHERE post_id=:post_id AND user_id=:user_id
    )`;
// 删除主收藏记录，仅当帖子仍对当前用户可见时执行
const deleteBookmark = `
  DELETE FROM n_post_bookmarks WHERE post_id=:post_id AND user_id=:user_id
    AND fn_can_view_post(:user_id,:post_id)=1`;
// 取消主收藏时同步清除该帖在当前用户所有收藏夹下的归属映射
const deletePostMappings = `
  DELETE FROM n_bookmark_collection_items WHERE post_id=:post_id AND owner_id=:user_id`;
// 幂等添加收藏夹条目，强制要求主收藏已存在且映射尚未建立
const insertMapping = `
  INSERT INTO n_bookmark_collection_items (collection_id,post_id,owner_id,added_at)
  SELECT :collection_id,:post_id,:user_id,SYS_EXTRACT_UTC(SYSTIMESTAMP) FROM dual
  WHERE EXISTS (
    SELECT 1 FROM n_post_bookmarks WHERE post_id=:post_id AND user_id=:user_id
  ) AND NOT EXISTS (
    SELECT 1 FROM n_bookmark_collection_items WHERE collection_id=:collection_id AND post_id=:post_id
  )`;
// 从指定收藏夹移除单个帖子映射（不影响主收藏表）
const deleteMapping = `
  DELETE FROM n_bookmark_collection_items
  WHERE collection_id=:collection_id AND post_id=:post_id AND owner_id=:user_id`;
// 收藏夹内容发生变化后刷新其 updated_at 时间戳
const touchCollection = `
  UPDATE n_bookmark_collections SET updated_at=SYS_EXTRACT_UTC(SYSTIMESTAMP)
  WHERE collection_id=:collection_id AND owner_id=:user_id`;

/** 收藏夹功能依赖的全部 5 个 Oracle 数据库对象名，用于判别库表是否完全迁移或完全未迁移。 */
const t28ObjectNames = [
  'N_BOOKMARK_COLLECTIONS', 'N_BOOKMARK_COLLECTION_ITEMS', 'SEQ_BOOKMARK_COLLECTION_ID',
  'IDX_BM_COLL_OWNER', 'IDX_BM_ITEM_OWNER_POST'
];

/**
 * 判定取消主收藏时是否应连带清理收藏夹映射表。
 * 全部依赖对象就绪返回 `true`；仅当确认完全未安装且当前 schema 无同名对象/公共同义词时降级返回 `false`；
 * 任何半迁移、跨 schema 或元数据异常状态均直接抛出 503，防止产生孤立映射。
 */
async function bookmarkDeleteUsesMappings(connection:oracledb.Connection): Promise<boolean> {
  try {
    const checks=await readFeatureSchemaChecks(connection,feature);
    if (checks.length !== t28ObjectNames.length) return v2ServiceUnavailable();
    // 全部表、序列和索引均就绪，正常清理映射表
    if (checks.every(step=>step.status==='ready')) return true;
    // 若存在部分已建或已记录迁移状态，说明处于不一致的半迁移态，拒绝继续写入
    if (!checks.every(step=>step.status==='missing' && !step.recorded)) return v2ServiceUnavailable();

    const namespace = await v2One(connection,
      "SELECT USER AS user_name, SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') AS schema_name FROM dual");
    if (!namespace?.USER_NAME || namespace.USER_NAME !== namespace.SCHEMA_NAME) return v2ServiceUnavailable();

    // Table and index checks alone miss a view or synonym using the name.
    // 进一步排查用户对象和公共同义词，避免跳过由视图/同义词承载的映射表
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

/**
 * 根据请求参数 `collection_id` 构造收藏列表 SQL 的追加过滤子句。
 * 未传参时返回 `null`；传 `'unassigned'` 返回不属于任何收藏夹的 `NOT EXISTS` 条件；
 * 传具体收藏夹 ID 时先校验所有权，再返回匹配该收藏夹的 `EXISTS` 条件。
 */
export async function bookmarkCollectionFilter(
  event: H3Event, connection: oracledb.Connection, userId: number
): Promise<{ clause: string; binds: Record<string, number> } | null> {
  const raw=getQuery(event).collection_id;
  if (raw===undefined) return null;
  if (typeof raw!=='string' || raw.length===0) v2BadRequest('collection_id 参数错误');
  const filter:CollectionFilter=raw==='unassigned' ? raw : parsePositiveSafeId(raw,'collection_id');
  await requireFeatureSchema(connection,feature);
  // 指定具体收藏夹时必须先确认该收藏夹归当前用户所有，否则返回 404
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

/**
 * 写入帖子主收藏状态并维护与收藏夹映射表的联动一致性。
 * 事务内持用户行锁，在写前与提交前两次校验帖子可见性；取消收藏时先清映射再删主收藏，
 * 避免产生失去主收藏支撑的悬空收藏夹条目。
 */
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
      // 若收藏夹表已部署，必须先删映射再删主收藏，保持两表外键/语义一致
      if (await bookmarkDeleteUsesMappings(connection)) {
        await v2Execute(connection,deletePostMappings,binds,false);
      }
      await v2Execute(connection,deleteBookmark,binds,false);
    }
    // Keep visible no-op success and roll back both tables if visibility
    // changes before the commit.
    // 提交前二次复核可见性，防止事务执行期间帖子被删除或权限收紧
    await v2RequireInteractionVisibility(connection,userId,postId);
  });
  return v2Ok({post_id:postId,is_bookmarked:bookmarked});
}

/**
 * 将指定帖子加入或移出当前用户的收藏夹。
 * 移出操作仅删除映射关系并保留主收藏；加入操作会自动确保主收藏记录存在、插入映射并刷新收藏夹更新时间，
 * 同时复核主收藏实际落库与提交前帖子可见性，防止并发取消收藏或权限变更导致不一致。
 */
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
    // 先锁用户再锁目标收藏夹，与收藏夹 CRUD 保持一致的加锁顺序以防死锁
    await lockBookmarkOwner(connection,userId);
    if (!await v2One(connection,bookmarkCollectionSql.lockOwned,owner)) v2NotFound('收藏夹不存在');
    if (!add) {
      // 仅当确实删除了映射行时才刷新收藏夹 updated_at
      if (await v2Execute(connection,deleteMapping,target,false)>0) {
        await v2Execute(connection,touchCollection,owner,false);
      }
      return;
    }
    await v2RequireInteractionVisibility(connection,userId,postId);
    const primary={post_id:postId,user_id:userId};
    // 加入收藏夹会自动补齐主收藏记录，保证“在收藏夹中必已收藏”的不变量
    await v2Execute(connection,ensureBookmark,primary,false);
    const inserted=await v2Execute(connection,insertMapping,target,false);
    if (inserted>0) await v2Execute(connection,touchCollection,owner,false);
    // 确认主收藏真实存在；若因并发不可见导致未写入则先按可见性报错，否则报 503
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
