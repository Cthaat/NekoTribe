import { randomUUID } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import type { ExportFailure } from '../../../shared/utils/export-failure';
import { b31Conflict, b31Gone, b31NotFound, b31Unprocessable } from './errors';

export const EXPORT_TTL_SECONDS = 86400;
export type ExportFormat = 'json' | 'markdown' | 'zip';
export type ExportStatus = 'pending' | 'running' | 'ready' | 'expired' | 'failed';

export interface ExportJobRecord extends ExportFailure {
  id: string;
  userId: number;
  format: ExportFormat;
  status: ExportStatus;
  createdAt: string;
  expiresAt: string;
  artifactBytes: number | null;
}

interface StoredExportJob extends ExportJobRecord {
  expiresAtMs: number;
  payload: Buffer | null;
  contentType: string;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function buildDeterministicZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const compressed = deflateRawSync(entry.data);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    locals.push(local, compressed);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);

    offset += local.length + compressed.length;
  }

  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDir, eocd]);
}

export interface AccountExportDataInput {
  posts?: Array<{ post_id: number; content: string | null; created_at: string }>;
  bookmarks?: Array<{ post_id: number; created_at: string }>;
}

export function buildAccountExportPayload(
  userId: number,
  format: ExportFormat,
  createdAt: string,
  data?: AccountExportDataInput
): { contentType: string; payload: Buffer } {
  const posts = data?.posts ?? [];
  const bookmarks = data?.bookmarks ?? [];
  const manifest = {
    userId,
    format,
    exportedAt: createdAt,
    version: 'b31-export-v1',
    postsCount: posts.length,
    bookmarksCount: bookmarks.length
  };
  const profile = { userId };
  if (format === 'json') {
    return {
      contentType: 'application/json; charset=utf-8',
      payload: Buffer.from(JSON.stringify({ manifest, profile, posts, bookmarks }, null, 2), 'utf8')
    };
  }
  if (format === 'markdown') {
    const lines = [
      '# NekoTribe Export',
      '',
      `- User ID: ${userId}`,
      `- Exported At: ${createdAt}`,
      `- Posts: ${posts.length}`,
      `- Bookmarks: ${bookmarks.length}`,
      ''
    ];
    if (posts.length > 0) {
      lines.push('## Posts', '');
      for (const post of posts) {
        lines.push(`### Post ${post.post_id}`, '', post.created_at, '');
        if (post.content) lines.push(post.content, '');
      }
    }
    if (bookmarks.length > 0) {
      lines.push('## Bookmarks', '');
      for (const bm of bookmarks) {
        lines.push(`- Post ${bm.post_id} · ${bm.created_at}`);
      }
      lines.push('');
    }
    return {
      contentType: 'text/markdown; charset=utf-8',
      payload: Buffer.from(lines.join('\n'), 'utf8')
    };
  }
  return {
    contentType: 'application/zip',
    payload: buildDeterministicZip([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
      { name: 'profile.json', data: Buffer.from(JSON.stringify(profile, null, 2), 'utf8') },
      { name: 'posts.json', data: Buffer.from(`${JSON.stringify(posts, null, 2)}\n`, 'utf8') },
      { name: 'bookmarks.json', data: Buffer.from(`${JSON.stringify(bookmarks, null, 2)}\n`, 'utf8') }
    ])
  };
}

export function createAccountExportStore() {
  const jobs = new Map<string, StoredExportJob>();

  function toPublic(job: StoredExportJob): ExportJobRecord {
    return {
      id: job.id,
      userId: job.userId,
      format: job.format,
      status: job.status,
      errorCode: job.errorCode,
      failedAt: job.failedAt,
      createdAt: job.createdAt,
      expiresAt: job.expiresAt,
      artifactBytes: job.artifactBytes
    };
  }

  function expireIfNeeded(job: StoredExportJob, nowMs: number): void {
    if (nowMs >= job.expiresAtMs || job.status === 'expired') {
      job.status = 'expired';
      job.payload = null;
      job.artifactBytes = null;
    }
  }

  function buildPayload(
    userId: number,
    format: ExportFormat,
    createdAt: string,
    data?: AccountExportDataInput
  ): { contentType: string; payload: Buffer } {
    return buildAccountExportPayload(userId, format, createdAt, data);
  }

  function createJob(
    userId: number,
    rawFormat: unknown,
    options: {
      deferReady?: boolean;
      now?: Date;
      data?: {
        posts?: Array<{ post_id: number; content: string | null; created_at: string }>;
        bookmarks?: Array<{ post_id: number; created_at: string }>;
      };
    } = {}
  ): ExportJobRecord {
    if (rawFormat !== 'json' && rawFormat !== 'markdown' && rawFormat !== 'zip') {
      b31Unprocessable('导出格式仅支持 json、markdown 或 zip');
    }
    const now = options.now ?? new Date();
    const nowMs = now.getTime();
    for (const existing of jobs.values()) {
      if (existing.userId !== userId) continue;
      expireIfNeeded(existing, nowMs);
      if (existing.status === 'pending' || existing.status === 'running') {
        b31Conflict('已有进行中的导出任务');
      }
    }
    const createdAt = now.toISOString();
    const expiresAtMs = nowMs + EXPORT_TTL_SECONDS * 1000;
    const ready = !options.deferReady;
    const built = ready ? buildPayload(userId, rawFormat, createdAt, options.data) : null;
    const job: StoredExportJob = {
      id: randomUUID().replaceAll('-', ''),
      userId,
      format: rawFormat,
      status: ready ? 'ready' : 'pending',
      errorCode: null,
      failedAt: null,
      createdAt,
      expiresAt: new Date(expiresAtMs).toISOString(),
      expiresAtMs,
      artifactBytes: built ? built.payload.length : null,
      payload: built ? built.payload : null,
      contentType: built ? built.contentType : 'application/octet-stream'
    };
    jobs.set(job.id, job);
    return toPublic(job);
  }

  function getStatus(userId: number, id: string, now = new Date()): ExportJobRecord {
    const job = jobs.get(id);
    if (!job || job.userId !== userId) b31NotFound('导出任务不存在');
    expireIfNeeded(job, now.getTime());
    return toPublic(job);
  }

  function download(userId: number, id: string, now = new Date()): { contentType: string; payload: Buffer } {
    const job = jobs.get(id);
    if (!job || job.userId !== userId) b31NotFound('导出任务不存在');
    expireIfNeeded(job, now.getTime());
    if (job.status === 'expired') b31Gone('导出链接已过期并清理');
    if (job.status !== 'ready' || !job.payload) b31Conflict('导出任务尚未就绪');
    return { contentType: job.contentType, payload: job.payload };
  }

  return { createJob, getStatus, download };
}

export const defaultAccountExportStore = createAccountExportStore();
