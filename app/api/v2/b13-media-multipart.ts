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

export class B13PartUploadError extends Error {
  readonly statusCode?: number;

  constructor(message: string, statusCode?: number) {
    super(redactUploadErrorMessage(message));
    this.name = 'B13PartUploadError';
    this.statusCode = statusCode;
  }
}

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

export async function v2PutS3MediaPart(
  url: string,
  chunk: Blob,
  signal?: AbortSignal
): Promise<string> {
  const cleanUrl = redactSignedUploadUrl(url);
  let response: Response;
  try {
    // Strip MIME type from the sliced Blob and omit credentials/redirects per B1.3 SigV4 rules.
    response = await fetch(url, {
      method: 'PUT',
      body: new Blob([chunk]),
      credentials: 'omit',
      redirect: 'error',
      signal
    });
  } catch (error) {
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

  const etag = response.headers.get('etag')?.trim() ?? '';
  if (!etag) {
    throw new B13PartUploadError(`Multipart part response missing exposed ETag header (${cleanUrl})`);
  }
  return etag;
}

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

export interface V2B13UploadFileParams {
  file: File;
  accessScope: B13AccessScope;
  altText?: string;
  description?: string;
  signal?: AbortSignal;
  onProgress?: (progress: B13UploadProgress) => void;
}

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
