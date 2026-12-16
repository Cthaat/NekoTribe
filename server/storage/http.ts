// 存储层 HTTP 传输辅助模块：提供上传多部分分类修正、扩展名 MIME 推断、
// HTTP Range 单段解析、存储 HTTP 错误类及本地文件安全读取响应构建。
// 下游由 LocalStorageProvider、S3StorageProvider 及上传路由调用。
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import type formidable from 'formidable';
import type { StorageReadRequest, StorageReadResult } from './types';

// 覆写 formidable 的 onPart 钩子：依据 originalFilename 是否为 null 严格区分普通表单字段与文件，
// 避免无 Content-Type 的上传文件被误判为字段，或带 MIME 的文本字段被误当成文件。
export function classifyMultipartPartsByFilename(form: ReturnType<typeof formidable>): void {
  const handlePart = form.onPart.bind(form);
  form.onPart = part => {
    // Formidable uses the MIME value to choose between file and field parsing.
    part.mimetype = part.originalFilename === null ? null : (part.mimetype || 'application/octet-stream');
    return handlePart(part);
  };
}

// 常见受托管文件扩展名到标准 MIME 类型的静态映射表。
const MIME_BY_EXTENSION: Record<string, string> = {
  '.7z': 'application/x-7z-compressed',
  '.avif': 'image/avif',
  '.csv': 'text/csv',
  '.doc': 'application/msword',
  '.docx':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.gif': 'image/gif',
  '.gz': 'application/gzip',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.oga': 'audio/ogg',
  '.ogm': 'video/ogg',
  '.ogv': 'video/ogg',
  '.opus': 'audio/ogg',
  '.odp': 'application/vnd.oasis.opendocument.presentation',
  '.ods': 'application/vnd.oasis.opendocument.spreadsheet',
  '.odt': 'application/vnd.oasis.opendocument.text',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx':
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.rar': 'application/vnd.rar',
  '.rtf': 'application/rtf',
  '.spx': 'audio/ogg',
  '.tar': 'application/x-tar',
  '.tsv': 'text/tab-separated-values',
  '.txt': 'text/plain',
  '.wav': 'audio/wav',
  '.webm': 'video/webm',
  '.webp': 'image/webp',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx':
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xml': 'application/xml',
  '.zip': 'application/zip'
};

// 解析后的字节范围闭区间 [start, end]（包含两端偏移）。
interface ParsedByteRange {
  start: number;
  end: number;
}

// 解析本地对象读取请求中的 Range 头；空值表示请求完整对象。
export function parseLocalByteRange(header:string|null|undefined,size:number):ParsedByteRange|null {
  const value=header?.trim();
  return value?parseRangeHeader(value,size):null;
}

// 存储层标准 HTTP 错误，携带状态码与需透传给响应的附加头（如 416 的 Content-Range）。
export class StorageHttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
    public readonly headers: Record<string,string> = {}
  ) {
    super(message);
    this.name = 'StorageHttpError';
  }
}

// 根据文件路径扩展名推断 MIME 类型，未收录时兜底为 application/octet-stream。
export function inferMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return (
    MIME_BY_EXTENSION[ext] || 'application/octet-stream'
  );
}

// 解析单个 HTTP Range 字节范围（支持 bytes=start-end、bytes=start- 与后缀 bytes=-suffix）；
// 拒绝多段范围、非法语法、非正后缀长度或越界区间，统一抛出带 Content-Range 的 416 错误。
function parseRangeHeader(
  rangeHeader: string,
  fileSize: number
): ParsedByteRange {
  const matched = /^bytes=(\d*)-(\d*)$/i.exec(
    rangeHeader.trim()
  );

  if (!matched) {
    throw new StorageHttpError(
      416,
      'Invalid range header',
      {'Content-Range':`bytes */${fileSize}`}
    );
  }

  const rawStart = matched[1];
  const rawEnd = matched[2];

  let start = rawStart ? Number.parseInt(rawStart, 10) : NaN;
  let end = rawEnd ? Number.parseInt(rawEnd, 10) : NaN;

  if (Number.isNaN(start)) {
    // 后缀范围（bytes=-N）：取文件末尾最后 N 个字节，不足 N 时截断至偏移 0。
    const suffixLength = Number.isNaN(end) ? 0 : end;
    if (suffixLength <= 0) {
      throw new StorageHttpError(
        416,
        'Invalid range header',
        {'Content-Range':`bytes */${fileSize}`}
      );
    }

    start = Math.max(fileSize - suffixLength, 0);
    end = fileSize - 1;
  } else {
    // 开放结尾或超出文件尾部的结束偏移统一钳制到最后一个字节。
    if (Number.isNaN(end) || end >= fileSize) {
      end = fileSize - 1;
    }
  }

  if (
    start < 0 ||
    end < start ||
    start >= fileSize
  ) {
    throw new StorageHttpError(
      416,
      'Requested range not satisfiable',
      {'Content-Range':`bytes */${fileSize}`}
    );
  }

  return { start, end };
}

// 以 O_RDONLY | O_NOFOLLOW 打开本地文件并构造 HTTP 读取结果（200/206 或 HEAD 空流）。
// 不变量：拒绝符号链接与非常规文件；HEAD 或异常路径均确保及时关闭文件描述符防止句柄泄漏。
export async function createLocalReadResult(
  filePath: string,
  request: StorageReadRequest
): Promise<StorageReadResult> {
  const file=await fs.promises.open(filePath,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const stat=await file.stat();
    if(!stat.isFile())throw new StorageHttpError(404,'文件不存在');
    const contentType=inferMimeType(filePath);
    const headers:Record<string,string>={
      'Accept-Ranges':'bytes',
      'Cache-Control':'public, max-age=31536000, immutable',
      'Content-Type':contentType,
      'X-Content-Type-Options':'nosniff',
      ETag:`"${stat.size}-${stat.mtimeMs}"`,
      'Last-Modified':stat.mtime.toUTCString()
    };
    // HEAD 请求无需解析 Range，直接返回完整文件元信息并立即关闭句柄。
    const range=request.headOnly ? null : parseLocalByteRange(request.rangeHeader,stat.size);
    headers['Content-Length']=String(range?range.end-range.start+1:stat.size);
    if(range)headers['Content-Range']=`bytes ${range.start}-${range.end}/${stat.size}`;
    if (request.headOnly) {
      await file.close();
      return { statusCode: 200, headers, stream: Readable.from([]) };
    }
    return {
      statusCode:range?206:200,
      headers,
      stream:file.createReadStream(range?{start:range.start,end:range.end}:{})
    };
  } catch(error) { await file.close(); throw error; }
}
