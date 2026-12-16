// 托管公开存储对象的读取端点（GET /storage/**，同目录 .head.ts 复用本处理器响应 HEAD 请求）。
// 职责：将路由片段规范化为存储键，对 B1.3 分片发布的帖子媒体额外查库校验发布态与可信 MIME 类型，
// 支持 HTTP Range 分段流式响应，并在默认头像对象缺失时回退输出内置不可变 PNG。
import {
  type H3Event,
  send,
  sendStream,
  setResponseHeader,
  setResponseStatus
} from 'h3';
import {
  DEFAULT_AVATAR_STORAGE_KEY,
  getStorageProvider,
  managedPublicUrlToStorageKey
} from '~/server/storage';
import { StorageHttpError } from '~/server/storage/http';

// 内置 64x64 默认头像 PNG 字节缓冲，用于在对象存储未初始化默认头像文件时兜底返回。
const DEFAULT_AVATAR_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAA/UlEQVR42u2YOw4CMQxENyOuyg2oKai5AbejouQI9FCQOJOf8lyuVva8OJE/6fl6HyubjsUNAAAAAAAAAJa2UyO/t/vj68v1cm4RKNl7oV/pTTHUU33ODyMBMsV5GdRZvZ1B/dV7GagDFWdpSQIZAAAAAMLtjaUvIgPRs3S1pbYMFAkyNtXOK5QpyzsSmN/AX3H2gSY12k4vPFJSyAA49tkLucbCmvcdfMT27UgYQ5OoD7vVJOrDzjWP+lgITaU+EGibOtDt+EvDUYkBAGATgEbzVH24na5QtyQUBdKQbZQxhEZt1FzONWop63JbtVZZeKSkkAEAAAAAADCHfQBIWmGUrvIeKwAAAABJRU5ErkJggg==',
  'base64'
);

// 输出内置默认头像并设置 1 年不可变强缓存；HEAD 请求仅下发响应头并返回空体。
function sendDefaultAvatar(event: H3Event) {
  setResponseStatus(event, 200);
  setResponseHeader(event, 'Content-Type', 'image/png');
  setResponseHeader(
    event,
    'Cache-Control',
    'public, max-age=31536000, immutable'
  );
  setResponseHeader(
    event,
    'Content-Length',
    DEFAULT_AVATAR_PNG.length
  );
  return event.method === 'HEAD' ? send(event, '') : DEFAULT_AVATAR_PNG;
}

export default defineEventHandler(async event => {
  const segments = getRouterParam(event, 'segments');
  if (!segments) {
    throw createError({
      statusCode: 404,
      statusMessage: 'Not Found'
    });
  }

  // 优先经由受管 URL 解析器还原规范存储键，未命中时回退使用原始路径片段。
  const key =
    managedPublicUrlToStorageKey(`/storage/${segments}`) ||
    segments;

  try {
    let verifiedType:string | undefined;
    // B1.3 分片上传的公开帖子媒体必须查库确认已发布且取出服务端校验过的 MIME，防止未发布暂存文件泄漏或 MIME 伪造。
    if (key.startsWith('posts/b13/')) {
      const { getOracleConnection } = await import('~/server/utils/oracle');
      const { publishedType } = await import('~/server/services/v2/multipart-read');
      try {
        const db=await getOracleConnection();
        try { verifiedType=await publishedType(db,key); } finally { await db.close(); }
      } catch (error) {
        if (error instanceof StorageHttpError) throw error;
        throw new StorageHttpError(503,'媒体存储暂不可用');
      }
    }
    const result = await getStorageProvider().readObject(key, {
      headOnly: event.method === 'HEAD',
      rangeHeader:
        event.node.req.headers.range?.toString() || null
    });

    setResponseStatus(event, result.statusCode);
    // 若数据库已核实可信 MIME，则覆盖底层存储返回的 Content-Type。
    if (verifiedType) result.headers['Content-Type']=verifiedType;
    for (const [header, value] of Object.entries(
      result.headers
    )) {
      setResponseHeader(event, header, value);
    }

    return sendStream(event, result.stream);
  } catch (error) {
    // 默认头像在存储桶中尚未落盘时，降级提供内置 PNG 避免前端大量 404 破图。
    if (
      error instanceof StorageHttpError &&
      error.statusCode === 404 &&
      key === DEFAULT_AVATAR_STORAGE_KEY
    ) {
      return sendDefaultAvatar(event);
    }

    // 透传存储层显式抛出的 HTTP 状态码与附加响应头（如 416 Content-Range）。
    if (error instanceof StorageHttpError) {
      for(const [header,value]of Object.entries(error.headers))setResponseHeader(event,header,value);
      throw createError({
        statusCode: error.statusCode,
        statusMessage: error.message
      });
    }

    throw createError({statusCode:500,statusMessage:'Internal Server Error'});
  }
});
