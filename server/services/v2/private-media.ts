// 本文件实现私有媒体文件的受控鉴权读取与流式响应（支持 HEAD 与 HTTP Range 请求）。
// 核心流程：在独立数据库只读事务中验证查看者对媒体的访问作用域及分片上传发布态 MIME -> 规范化存储键 -> 调用底层存储流式输出。
// 安全不变量：强制禁用缓存、禁止浏览器 MIME 嗅探并以 attachment 方式下发，无权访问统一返回 404。

import {
  getHeader,
  getRouterParam,
  sendStream,
  setResponseHeader,
  setResponseStatus,
  type H3Event
} from 'h3';
import { getStorageProvider } from '~/server/storage';
import { StorageHttpError } from '~/server/storage/http';
import { normalizeLocalStorageKey } from '~/server/storage/local-path';
import { v2Auth, v2BadRequest, v2Connection, v2NotFound, v2ServerError, v2Throw } from '~/server/utils/v2';
import { readPrivateMediaAccess } from './direct-media-links';

/**
 * 在独立只读事务中核验 `viewerId` 是否有权读取指定私有媒体，返回规范化后的存储键与可信 MIME 类型。
 * 若对象属于分片直传（`b13/v1`）命名空间，需额外通过 `multipart-read` 校验其已发布的 MIME 元信息。
 */
async function authorizedStorageKey(event: H3Event, viewerId: number, mediaId: number) {
  let row;
  // 非分片媒体或未声明类型时默认降级为通用二进制流，配合 nosniff 避免浏览器误解析
  let mime='application/octet-stream';
  try {
    const connection = await v2Connection(event);
    try {
      // 使用只读事务保证权限查询与分片发布态查询读取同一数据库快照
      await connection.execute('SET TRANSACTION READ ONLY');
      row = await readPrivateMediaAccess(connection,viewerId,mediaId);
      if (typeof row?.STORAGE_KEY==='string' && /^private\/(?:post|chat)\/b13\/v1\//.test(row.STORAGE_KEY)) {
        const {publishedType}=await import('./multipart-read');
        const scope=row.ACCESS_SCOPE;
        if (scope!=='chat' && scope!=='post') throw new StorageHttpError(503,'媒体存储暂不可用');
        mime=await publishedType(connection,row.STORAGE_KEY,{mediaId,scope});
      }
      await connection.commit();
    } catch (error) {
      try { await connection.rollback(); } catch { /* Preserve the authorization failure. */ }
      throw error;
    } finally {
      await connection.close();
    }
  } catch (error) {
    // 区分明确缺失（404）、存储/Schema 暂不可用（503）与未预期内部错误（500）
    if (error instanceof StorageHttpError) {
      if (error.statusCode===404) v2NotFound('媒体不存在');
      v2Throw(503,'媒体存储暂不可用');
    }
    if (typeof error === 'object' && error !== null && (
      ('statusCode' in error && error.statusCode === 503) ||
      ('errorNum' in error && (error.errorNum === 904 || error.errorNum === 942)) ||
      ('code' in error && (error.code === 'ORA-00904' || error.code === 'ORA-00942'))
    )) {
      v2Throw(503, '媒体存储暂不可用');
    }
    v2ServerError();
  }

  // 核对权限查询返回的作用域与存储键合法性，任意异常统一收敛为 404 防止泄露资源存在性
  const scope = row?.ACCESS_SCOPE;
  if ((scope !== 'chat' && scope !== 'post') || typeof row?.STORAGE_KEY !== 'string') {
    v2NotFound('媒体不存在');
  }
  let key;
  try {
    key = normalizeLocalStorageKey(row.STORAGE_KEY);
  } catch {
    v2NotFound('媒体不存在');
  }
  // 再次确保规范化后的路径严格位于对应作用域的私有目录下
  if (!key.startsWith(`private/${scope}/`)) v2NotFound('媒体不存在');
  return {key,mime};
}

/**
 * 私有媒体下载 HTTP 处理器：完成鉴权、参数校验、底层对象读取（含 HEAD/Range 支持）及安全响应头封装。
 */
export async function readPrivateMediaContent(event: H3Event) {
  // 禁止共享缓存保留私有媒体，并关闭浏览器内容类型嗅探防 XSS
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  setResponseHeader(event, 'X-Content-Type-Options', 'nosniff');
  const { userId } = v2Auth(event);
  const rawId = getRouterParam(event, 'id', { decode: true }) ?? '';
  const mediaId = Number(rawId);
  if (!/^[1-9][0-9]*$/.test(rawId) || !Number.isSafeInteger(mediaId)) v2BadRequest('id 参数错误');

  const {key,mime} = await authorizedStorageKey(event, userId, mediaId);
  let result;
  try {
    result = await getStorageProvider().readPrivateObject(key, {
      headOnly: event.method === 'HEAD',
      rangeHeader: getHeader(event, 'range')
    });
  } catch (error) {
    if (error instanceof StorageHttpError) {
      // 存储层 400/404 统一对外隐藏为 404；416 需透传 Content-Range 以便客户端修正分片范围
      if ([400, 404].includes(error.statusCode)) v2NotFound('媒体不存在');
      if (error.statusCode === 416) {
        const range = error.headers['Content-Range'];
        if (range) setResponseHeader(event, 'Content-Range', range);
        v2Throw(416, '请求范围无效');
      }
      if (error.statusCode === 503) v2Throw(503, '媒体存储暂不可用');
    }
    v2ServerError();
  }
  setResponseStatus(event, result.statusCode);
  // 仅白名单透传范围与长度响应头，避免底层存储私有头泄露
  for (const name of ['Accept-Ranges', 'Content-Length', 'Content-Range']) {
    const value = result.headers[name];
    if (value !== undefined) setResponseHeader(event, name, value);
  }
  setResponseHeader(event, 'Content-Type', mime);
  // 强制以附件形式下载，防止用户上传的 HTML/SVG 在同源上下文中内联执行
  setResponseHeader(event, 'Content-Disposition', 'attachment');
  return sendStream(event, result.stream);
}
