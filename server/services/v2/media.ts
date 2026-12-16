/**
 * V2 媒体资产上传与删除服务模块。
 * 负责 multipart/form-data 流式接收、请求级临时目录隔离与安全回收、公开/私密域（public/post/chat）
 * 存储与预览衍生图（blurhash/medium/thumb）落库、失败补偿清理，以及持锁引用校验和 Outbox/直删协同。
 */
import { createError, type H3Event } from 'h3';
import type { File, Fields, Files } from 'formidable';
import formidable from 'formidable';
import fs from 'node:fs/promises';
import path from 'node:path';
import { classifyMultipartPartsByFilename, StorageHttpError } from '~/server/storage/http';
import type oracledb from 'oracledb';
import { ownedPreviewKeys } from '~/server/storage/variant-keys';
import { storeBinding, uploadKeys, type Scope } from '~/server/storage/multipart-s3';
import mediaDelete from '../../../specifications/requirements/media-delete-references.json';
import { referencedByDirectMessage } from './direct-media-links';
import {
  deleteStorageReference,
  buildPublicUrlForKey,
  managedPublicUrlToStorageKey,
  ensureStorageTempDir,
  STORAGE_MEDIA_MAX_SIZE,
  storePostMediaFile
} from '~/server/storage';
import {
  v2EnsureMediaDescriptionColumn,
  v2MapMedia
} from '~/server/models/v2';
import {
  v2Auth,
  v2BadRequest,
  v2Conflict,
  v2Execute,
  v2NextId,
  v2NotFound,
  v2Ok,
  v2One,
  v2ServerError,
  v2StringOrNull
} from '~/server/utils/v2';

/** 兼容前端使用 `file` 或 `media` 表单字段名，提取首个上传文件。 */
function v2FirstFile(files: Files<string>): File | null {
  return files.file?.[0] ?? files.media?.[0] ?? null;
}

/** 判断 HTTP 请求头 `Content-Type` 主类型是否为 `multipart/form-data`。 */
function v2IsMultipart(event: H3Event): boolean {
  const contentType = event.node.req.headers['content-type']?.toString() ?? '';
  return contentType.split(';')[0]?.trim().toLowerCase() === 'multipart/form-data';
}

/** 统一抛出 50301 媒体存储暂不可用错误，隐藏底层存储或 Schema 缺失细节。 */
function mediaStorageUnavailable(): never {
  throw createError({
    statusCode: 503,
    statusMessage: 'Service temporarily unavailable',
    data: { code: 50301, message: '媒体存储暂不可用', data: null, meta: null }
  });
}

/**
 * 执行 multipart 媒体上传内部流程：
 * 创建请求独占临时目录 -> 解析表单与校验访问范围/元数据 -> 写入对象存储（含可选预览衍生图）
 * -> 在显式事务中写入 `n_media_assets` 并提交；任何阶段失败均安全回滚并按提交确认状态清理孤儿对象。
 */
async function v2UploadMultipartMedia(
  event: H3Event,
  connection: oracledb.Connection,
  requirePrivateScope: boolean
): Promise<V2MediaAsset> {
  const auth = v2Auth(event);
  const tempRoot = await ensureStorageTempDir();
  // This path is created by this request, never taken from a filename or row.
  const tempDir = await fs.mkdtemp(path.join(tempRoot, 'media-'));
  let storedMedia: Awaited<ReturnType<typeof storePostMediaFile>> | null = null;
  let databaseStarted = false;
  let commitAttempted = false;
  let committed = false;
  try {
    const form = formidable({
      multiples: false,
      uploadDir: tempDir,
      keepExtensions: true,
      maxFields: 1000,
      maxFiles: 1000,
      maxFieldsSize: 20 * 1024 * 1024,
      maxFileSize: STORAGE_MEDIA_MAX_SIZE,
      maxTotalFileSize: STORAGE_MEDIA_MAX_SIZE
    });
    classifyMultipartPartsByFilename(form);
    let fields: Fields<string>;
    let files: Files<string>;
    try { [fields, files] = await form.parse(event.node.req); }
    catch (error) {
      // Formidable numeric codes describe invalid or incomplete input. IO
      // failures with string errno codes remain internal errors.
      if (typeof error === 'object' && error !== null &&
          typeof Reflect.get(error, 'code') === 'number') v2BadRequest('媒体上传失败');
      throw error;
    }
    const scope = fields.access_scope?.[0] ?? 'public';
    if (scope !== 'public' && scope !== 'chat' && scope !== 'post') v2BadRequest('媒体访问范围无效');
    if (requirePrivateScope && scope === 'public') v2BadRequest('媒体访问范围无效');
    const privateScope = scope === 'public' ? undefined : scope;
    const file = v2FirstFile(files);
    if (!file) v2BadRequest('上传文件为空');
    const altText = fields.alt_text?.[0] || null;
    const description = fields.description?.[0] || null;
    if (Buffer.byteLength(altText ?? '') > 500 || Buffer.byteLength(description ?? '') > 1000) {
      v2BadRequest('媒体替代文本或描述过长');
    }
    // 写入对象前先探测 `access_scope` 列是否存在，避免私密媒体在旧 Schema 上产生孤儿文件。
    if (privateScope) {
      try { await v2One(connection, 'SELECT access_scope FROM n_media_assets WHERE 1=0'); }
      catch { mediaStorageUnavailable(); }
    }
    // 仅公开媒体且预览草案开关与数据库衍生列均就绪时才生成 blurhash 与中图/缩略图。
    const withPreviews = !privateScope && process.env.NEKO_MEDIA_DRAFT_COMPILED === '1' &&
      await v2One(connection, 'SELECT COUNT(*) AS n FROM user_tab_columns WHERE table_name=\'N_MEDIA_ASSETS\' AND column_name IN (\'BLURHASH\',\'MEDIUM_STORAGE_KEY\')')
        .then(row => Number(row?.N) === 2);
    storedMedia = await storePostMediaFile(auth.userId, file, privateScope, withPreviews);
    const preview = storedMedia.previews;
    databaseStarted = true;
    const mediaId = await v2NextId(connection, 'seq_media_id');
    if (!Number.isSafeInteger(mediaId) || mediaId <= 0) v2ServerError();
    // 私密域资产不暴露直连对象地址，统一返回受鉴权代理端点路径。
    const contentUrl = privateScope ? `/api/v2/media/${mediaId}/content` : storedMedia.url;
    await v2EnsureMediaDescriptionColumn(connection);
    await v2Execute(connection, `
      INSERT INTO n_media_assets (
        media_id, owner_user_id, media_type, file_name, storage_key,
        public_url, file_size, mime_type, width, height, duration,
        thumbnail_url, alt_text, description, status${privateScope ? ', access_scope' : ''}${preview ? ', blurhash, medium_storage_key' : ''}
      ) VALUES (
        :media_id, :owner_user_id, :media_type, :file_name, :storage_key,
        :public_url, :file_size, :mime_type, :width, :height, :duration,
        :thumbnail_url, :alt_text, :description, 'ready'${privateScope ? ', :access_scope' : ''}${preview ? ', :blurhash, :medium_key' : ''}
      )
    `, {
      media_id: mediaId, owner_user_id: auth.userId,
      media_type: storedMedia.mediaType, file_name: storedMedia.originalName,
      storage_key: storedMedia.key, public_url: contentUrl,
      file_size: storedMedia.size, mime_type: storedMedia.contentType,
      width: storedMedia.metadata.width, height: storedMedia.metadata.height,
      duration: storedMedia.metadata.duration, thumbnail_url: privateScope ? null : storedMedia.thumbnailUrl,
      alt_text: altText,
      description,
      ...(preview ? {blurhash:preview.blurhash, medium_key:preview.medium.key} : {}),
      ...(privateScope ? {access_scope: privateScope} : {})
    }, false).catch((error: unknown) => {
      // Oracle ORA-00904/ORA-00942 表示私密列或表尚未迁移到位，映射为 503。
      if (privateScope && typeof error === 'object' && error !== null && (
        ('errorNum' in error && (error.errorNum === 904 || error.errorNum === 942)) ||
        ('code' in error && (error.code === 'ORA-00904' || error.code === 'ORA-00942'))
      )) mediaStorageUnavailable();
      throw error;
    });
    const row = await v2One(connection,
      'SELECT * FROM n_media_assets WHERE media_id = :media_id',
      {media_id: mediaId});
    if (!row) throw new Error('Media insert did not return a row');
    const result = v2MapMedia(row);
    if (privateScope) {
      result.public_url = contentUrl;
      result.thumbnail_url = null;
    }
    commitAttempted = true;
    await connection.commit();
    committed = true;
    return result;
  } catch (error) {
    let rollbackConfirmed = !databaseStarted;
    if (databaseStarted && !committed) {
      try { await connection.rollback(); rollbackConfirmed = true; }
      catch { rollbackConfirmed = false; }
    }
    // 仅在尚未发起 commit 且确认数据库已回滚时删除已上传对象；若 commit 结果未知则保留对象避免误删已提交数据。
    if (storedMedia && !commitAttempted && rollbackConfirmed) {
      for (const derivative of [storedMedia.previews?.thumb, storedMedia.previews?.medium]) {
        if (derivative) await deleteStorageReference({storageKey:derivative.key}).catch(() => console.warn('owned preview cleanup pending'));
      }
      try { await deleteStorageReference({storageKey: storedMedia.key}); }
      catch { console.warn('media upload object cleanup unavailable'); }
    }
    if (!rollbackConfirmed && !committed) throw new Error('Media upload rollback failed');
    throw error;
  } finally {
    // Remove only the request-owned directory, including ignored files and
    // partially parsed uploads. Retry transient Windows file-handle errors.
    try {
      if (path.dirname(path.resolve(tempDir)) !== path.resolve(tempRoot) ||
          !path.basename(tempDir).startsWith('media-')) throw new Error('Invalid temporary directory');
      await fs.rm(tempDir, {recursive: true, force: true, maxRetries: 3, retryDelay: 10});
    }
    catch { console.warn('media upload temporary cleanup unavailable'); }
  }
}

/**
 * 媒体上传对外接口入口。
 * 要求已登录且请求体为 `multipart/form-data`，并将存储层抛出的类型/体积白名单错误或 503 映射为标准 V2 响应。
 */
export async function v2UploadMedia(
  event: H3Event,
  connection: oracledb.Connection,
  requirePrivateScope = false
): Promise<V2Response<V2MediaAsset>> {
  v2Auth(event);
  if (!v2IsMultipart(event)) v2BadRequest('请使用 multipart/form-data 上传媒体文件');
  try {
    return v2Ok(await v2UploadMultipartMedia(event, connection, requirePrivateScope), 'media uploaded');
  } catch (error) {
    if (error instanceof StorageHttpError) {
      if (error.statusCode === 400 && [
        '仅支持图片、视频、音频、文档、文本或压缩包文件', '文件不能超过 500MB'
      ].includes(error.message)) v2BadRequest(error.message);
      if (error.statusCode === 503) mediaStorageUnavailable();
    }
    throw error;
  }
}

/**
 * 删除当前用户拥有的指定媒体资产。
 * 流程：事务内 `FOR UPDATE` 锁行 -> 分片上传会话一致性校验 -> 复核主图/衍生图/私聊业务引用
 * -> 普通资产走 Outbox 入队并随业务 `DELETE` 原子提交，提交后触发一次尽力异步回收；
 * 分片资产或旧模式在提交后直接按归属规则清理底层对象与预览衍生图。
 */
export async function v2DeleteMedia(
  event: H3Event,
  connection: oracledb.Connection,
  mediaId: number
): Promise<V2Response<null>> {
  const auth = v2Auth(event);
  const binds = { media_id: mediaId, user_id: auth.userId };
  let multipartStore: string | undefined;
  let ordinary = false;
  const row = await (async () => {
    try {
      const asset = await v2One(connection, `
        SELECT ${process.env.NEKO_MEDIA_DRAFT_COMPILED === '1' ? '*' : 'storage_key, public_url, thumbnail_url'} FROM n_media_assets
        WHERE media_id = :media_id AND owner_user_id = :user_id FOR UPDATE
      `, binds);
      if (!asset) v2NotFound('媒体不存在');
      const key = String(asset.STORAGE_KEY);
      // 分片上传（b13/v1）对象须反向核验已完成会话记录、预期对象键与当前存储绑定。
      if (/^(posts|private\/(?:post|chat))\/b13\/v1\//.test(key)) {
        const session = await v2One(connection,`SELECT store_id,staging_key,upload_id,access_scope FROM n_media_upload_sessions
          WHERE owner_id=:user_id AND media_id=:media_id AND state='complete'`,binds);
        if (!session) mediaStorageUnavailable();
        const keys=uploadKeys(auth.userId,mediaId,String(session.UPLOAD_ID),String(session.ACCESS_SCOPE) as Scope);
        if (keys.original!==key || keys.staging!==session.STAGING_KEY) mediaStorageUnavailable();
        try { multipartStore=storeBinding(String(session.STORE_ID)); } catch { mediaStorageUnavailable(); }
      }

      // A fresh read after acquiring the lock sees references committed by other writers.
      const reference = await v2One(connection, mediaDelete.checkReferences, { media_id: mediaId });
      if (reference || await referencedByDirectMessage(connection,mediaId)) v2Conflict('媒体正在使用');
      const derivatives = [
        v2StringOrNull(asset.MEDIUM_STORAGE_KEY),
        asset.THUMBNAIL_URL ? managedPublicUrlToStorageKey(String(asset.THUMBNAIL_URL)) : null
      ];
      for (const key of process.env.NEKO_MEDIA_DRAFT_COMPILED === '1' ? derivatives : []) {
        if (!key?.startsWith('posts/')) continue;
        // Apply the existing group/post URL and alias rules to each derivative.
        const referenceSql = mediaDelete.checkReferences.replace('FROM n_media_assets asset',
          'FROM (SELECT media_id, :variant_key AS storage_key, :variant_url AS public_url, thumbnail_url FROM n_media_assets) asset');
        if (await v2One(connection,referenceSql,{media_id:mediaId,variant_key:key,variant_url:buildPublicUrlForKey(key)})) {
          v2Conflict('媒体正在使用');
        }
      }

      // 开启 Outbox 模式下，普通非分片资产的删除意图与业务 DELETE 在同一事务中原子写入。
      ordinary = !multipartStore && process.env.NEKO_MEDIA_DRAFT_COMPILED === '1';
      if (ordinary) {
        const {enqueueOrdinaryDelete} = await import('./media-delete-outbox');
        const status=await enqueueOrdinaryDelete(connection,asset,auth.userId,mediaId).catch(mediaStorageUnavailable);
        if (status==='referenced') v2Conflict('媒体正在使用');
      }
      const deleted = await v2Execute(connection, `
        DELETE FROM n_media_assets WHERE media_id = :media_id AND owner_user_id = :user_id
      `, binds, false);
      if (deleted === 0) v2NotFound('媒体不存在');
      if (deleted !== 1) v2ServerError();
      await connection.commit();
      return asset;
    } catch (error) {
      await connection.rollback().catch(() => v2ServerError());
      throw error;
    }
  })();

  if (ordinary) {
    // Only the confirmed commit reaches here. Lost acknowledgements are
    // reconciled separately from committed Oracle intents by the same worker.
    const {recoverOrdinaryDeletes} = await import('./media-delete-outbox');
    await recoverOrdinaryDeletes(connection,mediaId).catch(() => console.warn('media cleanup pending',{mediaId}));
    return v2Ok(null,'media deleted');
  }
  // 非 Outbox 路径（分片上传或旧模式）：提交后直接删除原图及经所有权验证的衍生预览图。
  if (multipartStore) { try { storeBinding(multipartStore); } catch { mediaStorageUnavailable(); } }
  await deleteStorageReference({
    storageKey: v2StringOrNull(row.STORAGE_KEY),
    publicUrl: v2StringOrNull(row.PUBLIC_URL)
  });
  const medium = v2StringOrNull(row.MEDIUM_STORAGE_KEY);
  const thumbnail = v2StringOrNull(row.THUMBNAIL_URL);
  const owned = ownedPreviewKeys(String(row.STORAGE_KEY));
  if (medium || row.BLURHASH || (owned && thumbnail && managedPublicUrlToStorageKey(thumbnail) === owned.thumb)) {
    // 若存在预览衍生痕迹但键名与规范推导不一致，放弃直接删除并记录告警交由人工/对账处理。
    if (!owned || medium !== owned.medium || !thumbnail || managedPublicUrlToStorageKey(thumbnail) !== owned.thumb) {
      console.warn('media derivative ownership requires reconciliation', {mediaId});
      return v2Ok(null,'media deleted');
    }
    await deleteStorageReference({storageKey:owned.thumb});
    await deleteStorageReference({storageKey:medium});
  } else {
    await deleteStorageReference({publicUrl:thumbnail});
  }

  return {
    code: 200,
    message: 'media deleted',
    data: null,
    meta: null
  };
}
