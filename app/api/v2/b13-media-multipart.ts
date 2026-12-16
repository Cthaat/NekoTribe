// B1.3 媒体分片与本地回退上传客户端：编排上传计划初始化、S3 预签名分片直传、完成合并以及本地表单回退上传。
// 所有错误信息均做预签名 URL 脱敏处理，并禁止自动重定向以确保 SigV4 签名与访问域隔离安全。
import { v2Request } from './client';
import { v2UploadMedia } from './posts';
import type { V2MediaAsset } from '@/types/v2';
import {
  buildB13UploadReceipt,
  computeBlobSha256Hex,
  executeB13MultipartUpload,
  isValidB13UuidV4,
  normalizeB13MimeType,
  parseB13UploadCompleteResponse,
  parseB13UploadInitResponse,
  redactSignedUploadUrl,
  redactUploadErrorMessage,
  type B13AccessScope,
  type B13MediaUploadInitRequest,
  type B13MediaUploadPlan,
  type B13MediaUploadReceipt,
  type B13UploadProgress
} from '@/utils/b13-media-multipart';

// S3 单分片上传失败异常：构造时强制对错误文案脱敏，避免预签名参数泄露到前端日志
export class B13PartUploadError extends Error {
  readonly statusCode?: number;

  constructor(message: string, statusCode?: number) {
    super(redactUploadErrorMessage(message));
    this.name = 'B13PartUploadError';
    this.statusCode = statusCode;
  }
}

// 向后端初始化媒体上传计划（由服务端决定走 S3 分片直传或本地表单上传），并校验返回计划与文件大小、访问域匹配
export async function v2InitMediaUpload(
  payload: B13MediaUploadInitRequest,
  fileSize: number,
  signal?: AbortSignal
): Promise<B13MediaUploadPlan> {
  const envelope = await v2Request<unknown, Record<string, unknown>>(
    '/api/v2/media/uploads/init',
    {
      method: 'POST',
      body: { ...payload },
      signal,
      redirect: 'error'
    }
  );
  return parseB13UploadInitResponse(envelope, payload.access_scope, fileSize);
}

// 将单个文件分片 PUT 至对象存储预签名 URL，并返回响应头暴露的 ETag 供最终合并使用
export async function v2PutS3MediaPart(
  url: string,
  chunk: Blob,
  signal?: AbortSignal
): Promise<string> {
  const cleanUrl = redactSignedUploadUrl(url);
  let response: Response;
  try {
    // 遵循 B1.3 SigV4 规则：重新封装 Blob 去除 MIME 头、不携带站点凭据且禁止重定向
    // Strip MIME type from the sliced Blob and omit credentials/redirects per B1.3 SigV4 rules.
    response = await fetch(url, {
      method: 'PUT',
      body: new Blob([chunk]),
      credentials: 'omit',
      redirect: 'error',
      signal
    });
  } catch (error) {
    // 主动取消上传时原样透传 AbortError 以便上层识别为取消而非网络故障
    if (error instanceof Error && error.name === 'AbortError') {
      throw error;
    }
    throw new B13PartUploadError(`Multipart part upload network failure (${cleanUrl})`);
  }

  if (response.status !== 200) {
    throw new B13PartUploadError(
      `Multipart part upload failed with HTTP ${response.status} (${cleanUrl})`,
      response.status
    );
  }

  // CORS 配置必须暴露 ETag 响应头，否则无法构造 S3 CompleteMultipartUpload 回执
  const etag = response.headers.get('etag')?.trim() ?? '';
  if (!etag) {
    throw new B13PartUploadError(`Multipart part response missing exposed ETag header (${cleanUrl})`);
  }
  return etag;
}

// 提交所有分片 ETag 回执通知后端完成分片合并并落库媒体记录，返回校验后的媒体资产对象
export async function v2CompleteMediaUpload(
  uploadId: string,
  receipt: B13MediaUploadReceipt,
  accessScope: B13AccessScope,
  signal?: AbortSignal
): Promise<V2MediaAsset> {
  if (!isValidB13UuidV4(uploadId)) {
    throw new Error('Invalid multipart upload ID');
  }
  const normalizedReceipt = buildB13UploadReceipt(receipt.parts, receipt.parts.length);
  const envelope = await v2Request<unknown, Record<string, unknown>>(
    `/api/v2/media/uploads/${uploadId}/complete`,
    {
      method: 'POST',
      body: { parts: normalizedReceipt.parts },
      signal,
      redirect: 'error'
    }
  );
  return parseB13UploadCompleteResponse(envelope, accessScope) as V2MediaAsset;
}

// B1.3 统一媒体上传调用参数（支持公开/私有作用域、替代文本、描述、中断信号与进度回调）
export interface V2B13UploadFileParams {
  file: File;
  accessScope: B13AccessScope;
  altText?: string;
  description?: string;
  signal?: AbortSignal;
  onProgress?: (progress: B13UploadProgress) => void;
}

// B1.3 媒体上传主入口：串联 SHA-256 校验计算、初始化计划、自动选择 S3 分片直传或本地表单上传
export async function v2UploadMediaB13(
  params: V2B13UploadFileParams
): Promise<V2MediaAsset> {
  const { file, accessScope, altText, description, signal, onProgress } = params;
  const trimmedAlt = altText?.trim();
  const trimmedDesc = description?.trim();

  const receipt = await executeB13MultipartUpload({
    fileName: file.name,
    mimeType: normalizeB13MimeType(file.type),
    fileSize: file.size,
    accessScope,
    altText: trimmedAlt || undefined,
    description: trimmedDesc || undefined,
    signal,
    onProgress,
    computeSha256: () => computeBlobSha256Hex(file),
    initUpload: (payload, s) => v2InitMediaUpload(payload, file.size, s),
    // 本地上传回退分支：核对后端返回的 upload_path 与请求 accessScope 严格匹配，防止私有文件误传公开端点
    uploadLocal: async (plan, s) => {
      const form = new FormData();
      form.append('file', file);
      if (accessScope !== 'public') {
        form.append('access_scope', accessScope);
      }
      if (trimmedAlt) {
        form.append('alt_text', trimmedAlt);
      }
      if (trimmedDesc) {
        form.append('description', trimmedDesc);
      }
      const expectedPath = accessScope === 'public' ? '/api/v2/media' : '/api/v2/media/private';
      if (plan.upload_path !== expectedPath) {
        throw new Error('Local upload target mismatches scope');
      }
      return await v2UploadMedia(form, s);
    },
    slicePart: async (start, end) => file.slice(start, end),
    putS3Part: (_partNumber, url, chunk, s) => v2PutS3MediaPart(url, chunk, s),
    completeUpload: (uploadId, uploadReceipt, s) =>
      v2CompleteMediaUpload(uploadId, uploadReceipt, accessScope, s)
  });

  return receipt as V2MediaAsset;
}
