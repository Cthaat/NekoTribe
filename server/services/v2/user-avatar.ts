// 本文件实现用户头像上传与更新服务：解析 multipart 表单、校验真实文件魔数（jpg/png/gif）、
// 持久化到对象存储并在事务内落库媒体记录与用户头像 URL；同时负责事务失败时的存储补偿删除及临时文件清理。
// 尺寸上限、格式魔数与 SQL 策略定义源自 specifications/requirements/user-avatar.json。

import { open, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { formidable } from 'formidable';
import type { File, Files } from 'formidable';
import { getRequestHeader, setResponseHeader } from 'h3';
import type { H3Event } from 'h3';
import type { Connection } from 'oracledb';
import avatar from '../../../specifications/requirements/user-avatar.json';
import { deleteStorageReference, ensureStorageTempDir, storeValidatedAvatarFile } from '~/server/storage';
import { getStorageConfig } from '~/server/storage/config';
import { classifyMultipartPartsByFilename, StorageHttpError } from '~/server/storage/http';
import { validateS3Configuration } from '~/server/storage/providers/s3-request';
import { v2Auth, v2BadRequest, v2Execute, v2Ok, v2One, v2ServerError, v2Throw } from '~/server/utils/v2';

// 将策略中声明的十六进制文件头预编译为 Buffer，用于真实图片类型嗅探
const formats = avatar.formats.map(format => ({ ...format, prefix: Buffer.from(format.hex, 'hex') }));

/**
 * 校验上传临时文件的体积与二进制魔数前缀，清洗原始文件名，返回可用于入库的头像元数据。
 * 拒绝空文件、超限文件或伪造扩展名的非 jpg/png/gif 文件。
 */
async function inspectAvatar(file: File) {
  if (file.size < 1 || file.size > avatar.maxFileBytes) v2BadRequest('头像上传失败');
  const handle = await open(file.filepath, 'r').catch(() => v2ServerError());
  const bytes = Buffer.alloc(8);
  // 仅读取文件头前 8 字节识别魔数，确保无论读取成败都及时关闭文件句柄
  const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
    .finally(() => handle.close()).catch(() => v2ServerError());
  const format = formats.find(({ prefix }) => bytesRead >= prefix.length && bytes.subarray(0, prefix.length).equals(prefix));
  if (!format) v2BadRequest('头像仅支持 jpg、png、gif 图片');

  // 清洗原始文件名：超长或包含路径分隔符/控制字符时统一回退为安全默认名
  const name = file.originalFilename ?? '';
  const originalName = name && Buffer.byteLength(name) <= 255 && !/[\/\\\x00-\x1f\x7f]/.test(name)
    ? name : 'avatar' + format.extension;
  return { originalName, extension: format.extension, mimeType: format.mime, size: file.size };
}

/**
 * 处理当前登录用户的头像上传请求并返回新的 `avatar_url` 与 `avatar_media_id`。
 * 支持首选表单字段名（`file` 或 `avatar`）及另一字段名回退；
 * 写库前先校验存储配置并上传文件，若数据库事务提交前失败则回滚并补偿清理远端对象。
 */
export async function v2UpdateAvatar(
  event: H3Event,
  connection: Connection,
  preferredField: 'file' | 'avatar' = 'file'
): Promise<V2Response<V2AvatarData>> {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const { userId } = v2Auth(event);
  const contentType = getRequestHeader(event, 'content-type') ?? '';
  if (!/^multipart\/form-data(?:\s*;|$)/i.test(contentType)) v2BadRequest('请使用 multipart/form-data 上传头像');

  // 使用 S3 存储时提前检查凭证与端点配置，避免完整接收文件后再因存储不可用失败
  try {
    if (getStorageConfig().type === 's3') validateS3Configuration();
  } catch (error) {
    if (error instanceof StorageHttpError && error.statusCode === 503) v2Throw(503, error.message);
    v2ServerError();
  }

  const tempDir = resolve(await ensureStorageTempDir().catch(() => v2ServerError()));
  // 记录本次请求落盘的所有临时文件路径，便于在 finally 阶段彻底回收
  const paths = new Set<string>();
  try {
    const form = formidable({
      uploadDir: tempDir,
      maxFiles: avatar.maxFiles,
      maxFields: avatar.maxFields,
      maxFieldsSize: avatar.maxFieldBytes,
      maxFileSize: avatar.maxFileBytes,
      maxTotalFileSize: avatar.maxFileBytes
    });
    classifyMultipartPartsByFilename(form);
    form.on('fileBegin', (_, file) => paths.add(file.filepath));
    let files: Files;
    try {
      [, files] = await form.parse(event.node.req);
    } catch {
      v2BadRequest('头像上传失败');
    }
    // 优先读取路由约定的主字段，不存在时兼容另一常用字段名
    const alternateField = preferredField === 'file' ? 'avatar' : 'file';
    const file = files[preferredField]?.[0] ?? files[alternateField]?.[0];
    if (!file) v2BadRequest('上传文件为空');
    const validated = await inspectAvatar(file);
    const stored = await storeValidatedAvatarFile(userId, file.filepath, validated).catch(() => v2ServerError());

    // 区分“提交前异常”与“提交中异常”：仅在确认数据库成功回滚时才删除刚写入的对象存储，防止误删已提交头像
    let commitStarted = false;
    try {
      // 锁定用户行以序列化并发换头像请求，随后分配媒体 ID、插入媒体记录并更新用户头像字段
      if (!await v2One(connection, avatar.sql.lock, { user_id: userId })) v2ServerError();
      const id = Number((await v2One(connection, avatar.sql.next))?.ID);
      if (!Number.isSafeInteger(id) || id < 1) v2ServerError();
      const reference = { user_id: userId, media_id: id, public_url: stored.url };
      if (await v2Execute(connection, avatar.sql.insert, {
        ...reference, file_name: stored.originalName, storage_key: stored.key, file_size: stored.size, mime_type: stored.contentType
      }, false) !== 1) v2ServerError();
      if (await v2Execute(connection, avatar.sql.update, reference, false) !== 1) v2ServerError();
      commitStarted = true;
      await connection.commit();
      return v2Ok({ avatar_url: stored.url, avatar_media_id: id });
    } catch {
      if (!commitStarted) {
        const rolledBack = await connection.rollback().then(() => true, () => false);
        if (rolledBack) await deleteStorageReference({ storageKey: stored.key }).catch(() => {
          console.error('Avatar rollback storage cleanup failed');
        });
      }
      v2ServerError();
    }
  } finally {
    // 仅清理确实位于受控临时目录下的文件，忽略已被移动或提前删除的 ENOENT
    await Promise.all(Array.from(paths, async (file) => {
      if (dirname(resolve(file)) === tempDir) {
        await unlink(file).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') console.error('Avatar temporary cleanup failed');
        });
      }
    }));
  }
}
