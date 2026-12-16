/**
 * B3.1 账号数据异步导出任务存储与确定性 ZIP 归档服务：
 * 提供无外部依赖的 CRC32 与固定时间戳 ZIP 构造器，以及带单用户并发互斥、
 * 24 小时 TTL 惰性过期清理和归属权校验的导出任务管理器。
 */
import { randomUUID } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { b31Conflict, b31Gone, b31NotFound, b31Unprocessable } from './errors';

/** 导出产物默认有效期（24 小时，单位秒）。 */
export const EXPORT_TTL_SECONDS = 86400;
/** 支持的账号导出格式。 */
export type ExportFormat = 'json' | 'markdown' | 'zip';
/** 导出任务状态机：待处理 -> 执行中 -> 就绪 -> 已过期。 */
export type ExportStatus = 'pending' | 'running' | 'ready' | 'expired';

/** 对外暴露的导出任务元数据视图（不含二进制产物内容）。 */
export interface ExportJobRecord {
  id: string;
  userId: number;
  format: ExportFormat;
  status: ExportStatus;
  createdAt: string;
  expiresAt: string;
  artifactBytes: number | null;
}

/** 内部持有的导出任务完整记录，包含过期时间戳毫秒数与二进制缓冲区。 */
interface StoredExportJob extends ExportJobRecord {
  expiresAtMs: number;
  payload: Buffer | null;
  contentType: string;
}

/** 预计算的 IEEE 802.3 CRC-32 查找表（反转多项式 `0xedb88320`）。 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

/** 计算字节缓冲区的标准无符号 32 位 CRC-32 校验值。 */
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * 将内存文件条目打包为确定性 ZIP 缓冲区（Deflate 压缩，压缩方法 8）。
 * DOS 修改时间/日期字段固定为 0，确保相同输入始终产出逐字节一致的归档，便于完整性验证与测试。
 */
export function buildDeterministicZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const crc = crc32(entry.data);
    const compressed = deflateRawSync(entry.data);

    // 写入 Local File Header（签名 0x04034b50，最小解压版本 2.0，方法 8 = Deflate）。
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

    // 写入对应的 Central Directory Header（签名 0x02014b50）并记录本地头偏移量。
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

  // 拼接 Central Directory 与 End of Central Directory 记录（签名 0x06054b50）。
  const centralDir = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDir, eocd]);
}

/**
 * 创建内存态账号导出任务存储实例，提供创建、查询状态与下载能力。
 * 同一用户同时仅允许存在一个 `pending` 或 `running` 状态的导出任务。
 */
export function createAccountExportStore() {
  const jobs = new Map<string, StoredExportJob>();

  /** 剥离内部二进制载荷与毫秒时间戳，返回公开安全的任务视图。 */
  function toPublic(job: StoredExportJob): ExportJobRecord {
    return {
      id: job.id,
      userId: job.userId,
      format: job.format,
      status: job.status,
      createdAt: job.createdAt,
      expiresAt: job.expiresAt,
      artifactBytes: job.artifactBytes
    };
  }

  /** 惰性过期检查：到达过期时间后转为 `expired` 并释放内存中的产物 Buffer。 */
  function expireIfNeeded(job: StoredExportJob, nowMs: number): void {
    if (nowMs >= job.expiresAtMs || job.status === 'expired') {
      job.status = 'expired';
      job.payload = null;
      job.artifactBytes = null;
    }
  }

  /** 根据目标格式生成对应的导出载荷与响应 Content-Type。 */
  function buildPayload(userId: number, format: ExportFormat, createdAt: string): { contentType: string; payload: Buffer } {
    const manifest = { userId, format, exportedAt: createdAt, version: 'b31-export-v1' };
    const profile = { userId };
    if (format === 'json') {
      return {
        contentType: 'application/json; charset=utf-8',
        payload: Buffer.from(JSON.stringify({ manifest, profile, posts: [] }, null, 2), 'utf8')
      };
    }
    if (format === 'markdown') {
      return {
        contentType: 'text/markdown; charset=utf-8',
        payload: Buffer.from(`# NekoTribe Export\n\n- User ID: ${userId}\n- Exported At: ${createdAt}\n`, 'utf8')
      };
    }
    return {
      contentType: 'application/zip',
      payload: buildDeterministicZip([
        { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
        { name: 'profile.json', data: Buffer.from(JSON.stringify(profile, null, 2), 'utf8') },
        { name: 'posts.json', data: Buffer.from('[]\n', 'utf8') }
      ])
    };
  }

  /**
   * 为指定用户创建导出任务；若该用户已有未过期的进行中任务则抛出 409 冲突。
   * `options.deferReady` 为 true 时保持 `pending` 态以模拟异步排队场景，否则同步构建产物并直接 `ready`。
   */
  function createJob(
    userId: number,
    rawFormat: unknown,
    options: { deferReady?: boolean; now?: Date } = {}
  ): ExportJobRecord {
    if (rawFormat !== 'json' && rawFormat !== 'markdown' && rawFormat !== 'zip') {
      b31Unprocessable('导出格式仅支持 json、markdown 或 zip');
    }
    const now = options.now ?? new Date();
    const nowMs = now.getTime();
    // 扫描该用户历史任务并先行惰性过期，再判断是否仍存在活跃中的并发任务。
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
    const built = ready ? buildPayload(userId, rawFormat, createdAt) : null;
    const job: StoredExportJob = {
      id: randomUUID().replaceAll('-', ''),
      userId,
      format: rawFormat,
      status: ready ? 'ready' : 'pending',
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

  /** 查询导出任务状态；非本人任务统一返回 404 避免暴露他人任务 ID 存在性。 */
  function getStatus(userId: number, id: string, now = new Date()): ExportJobRecord {
    const job = jobs.get(id);
    if (!job || job.userId !== userId) b31NotFound('导出任务不存在');
    expireIfNeeded(job, now.getTime());
    return toPublic(job);
  }

  /** 下载导出产物：过期任务抛 410 Gone，尚未就绪抛 409 Conflict，非本人抛 404。 */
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

/** 默认进程级单例账号导出存储，供 B3.1 导出 API 路由共用。 */
export const defaultAccountExportStore = createAccountExportStore();
