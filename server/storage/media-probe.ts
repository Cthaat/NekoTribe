// 音视频富媒体元数据探测模块：通过并发受控且限定协议/解复用格式的 ffprobe 进程提取宽高与时长，
// 并提供无外部依赖的 RIFF/WAVE PCM 时长解析作为 WAV 文件兜底，供 server/storage/index.ts 调用。
import { execFile } from 'node:child_process';
import { open } from 'node:fs/promises';
import { promisify } from 'node:util';
import type { FileMetadata } from './types';

const runProbe = promisify(execFile);
// 探测并发闸门：最多同时运行 4 个 ffprobe 子进程，排队+执行共享 8 秒总超时预算。
const probeBudgetMs = 8000;
const probeSlots = 4;
let active = 0;
const waiters = new Set<() => void>();

// MIME 到 ffprobe 显式容器解复用器名称的映射，防止依赖自动探测误解析恶意容器。
const formats: ReadonlyMap<string, string> = new Map([
  ['audio/wav', 'wav'], ['audio/mpeg', 'mp3'], ['audio/ogg', 'ogg'],
  ['video/ogg', 'ogg'], ['video/mp4', 'mov'], ['video/webm', 'matroska'],
]);

// 构造受安全加固的 ffprobe 命令行参数：
// 强制 -protocol_whitelist file 防网络 SSRF，且对 mov/mp4 禁用外部数据引用与绝对路径访问。
export function mediaProbeArgs(filePath: string, mimeType: string): string[] | null {
  const format = formats.get(mimeType);
  if (!format) return null;
  return [
    ...(format === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
    '-v', 'quiet', '-protocol_whitelist', 'file', '-f', format,
    '-print_format', 'json', '-show_format', '-show_streams', '-i', filePath,
  ];
}

// 申请一个并发探测槽位；槽位已满时入队等待，超出总预算时间则主动放弃返回 false。
async function acquireSlot(): Promise<boolean> {
  if (active < probeSlots) {
    active++;
    return true;
  }
  return await new Promise(resolve => {
    const grant = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => { waiters.delete(grant); resolve(false); }, probeBudgetMs);
    waiters.add(grant);
  });
}

// 释放探测槽位：若有排队请求则直接移交槽位（保持 active 不变），否则递减活跃计数。
function releaseSlot(): void {
  const next = waiters.values().next().value;
  if (next) {
    waiters.delete(next);
    next();
  } else active--;
}

// ffprobe JSON 输出中单个音视频流的核心字段子集。
interface MediaProbeStream {
  codec_type?: string;
  width?: number;
  height?: number;
  duration?: string;
}

// 解析 ffprobe 标准输出 JSON，按“容器时长 > 视频流时长 > 音频流时长”优先级提取元数据并校验整数边界。
export function parseMediaProbe(stdout: string): FileMetadata {
  const report = JSON.parse(stdout) as { format?: { duration?: string }; streams?: MediaProbeStream[] };
  const video = report.streams?.find(stream => stream.codec_type === 'video');
  const audio = report.streams?.find(stream => stream.codec_type === 'audio');
  const raw = report.format?.duration || video?.duration || audio?.duration;
  const seconds = typeof raw === 'string' && raw.trim() ? Number(raw) : NaN;
  const duration = Math.round(seconds);
  return {
    width: typeof video?.width === 'number' && Number.isSafeInteger(video.width) && video.width > 0 ? video.width : null,
    height: typeof video?.height === 'number' && Number.isSafeInteger(video.height) && video.height > 0 ? video.height : null,
    duration: Number.isSafeInteger(duration) && seconds >= 0 ? duration : null,
  };
}

// 在统一超时预算与并发槽位约束下执行 ffprobe 探测；任意超限或执行异常均降级返回 null 并释放槽位。
export async function probeRichMedia(binary: string | undefined, filePath: string, mimeType: string): Promise<FileMetadata | null> {
  const args = mediaProbeArgs(filePath, mimeType);
  if (!binary || !args) return null;
  const deadline = performance.now() + probeBudgetMs;
  if (!await acquireSlot()) return null;
  try {
    // 扣除排队耗时后的剩余预算作为子进程 timeout，超限使用 SIGKILL 强制终止。
    const timeout = Math.floor(deadline - performance.now());
    if (timeout <= 0) return null;
    const { stdout } = await runProbe(binary, args, {
      timeout, maxBuffer:65536, killSignal:'SIGKILL', windowsHide:true,
    });
    return parseMediaProbe(stdout);
  } catch {
    return null;
  } finally {
    releaseSlot();
  }
}

// 纯字节解析标准 RIFF/WAVE（PCM=1 或 IEEE Float=3）音频时长（秒）：
// 严格校验 RIFF 总长度、最多 1024 个偶数对齐块、唯一 fmt/data 块及采样率/声道/位深一致性，
// 任何结构不符均返回 null，作为 ffprobe 缺失 WAV 时长时的安全兜底。
export async function pcmWaveDuration(filePath: string): Promise<number | null> {
  const file = await open(filePath, 'r');
  try {
    const header = Buffer.alloc(12);
    if ((await file.read(header, 0, 12, 0)).bytesRead !== 12 ||
        header.toString('ascii',0,4) !== 'RIFF' || header.toString('ascii',8,12) !== 'WAVE') return null;
    const end = header.readUInt32LE(4) + 8;
    if (end < 12 || end > (await file.stat()).size) return null;
    let position = 12;
    let byteRate = 0;
    let blockAlign = 0;
    let payloadSize: number | null = null;
    const chunk = Buffer.alloc(8);
    const format = Buffer.alloc(16);
    for (let chunks = 0; position + 8 <= end && chunks < 1024; chunks++) {
      if ((await file.read(chunk, 0, 8, position)).bytesRead !== 8) return null;
      const size = chunk.readUInt32LE(4);
      const start = position + 8;
      // RIFF 规范要求奇数长度块后追加 1 字节填充以保持 2 字节对齐。
      position = start + size + (size % 2);
      if (position > end) return null;
      switch (chunk.toString('ascii',0,4)) {
        case 'fmt ': {
          if (byteRate || size < 16 || (await file.read(format, 0, 16, start)).bytesRead !== 16) return null;
          const kind = format.readUInt16LE(0);
          const channels = format.readUInt16LE(2);
          const sampleRate = format.readUInt32LE(4);
          const bits = format.readUInt16LE(14);
          byteRate = format.readUInt32LE(8);
          blockAlign = format.readUInt16LE(12);
          // 校验编码为非压缩 PCM（1）或浮点 PCM（3），且 blockAlign/byteRate 与声道、位深、采样率严格匹配。
          if ((kind !== 1 && kind !== 3) || !channels || !sampleRate || !bits || bits % 8 ||
              channels * (bits / 8) !== blockAlign || sampleRate * blockAlign !== byteRate) return null;
          break;
        }
        case 'data':
          // 拒绝重复的 data 块，避免多段载荷导致时长歧义。
          if (payloadSize !== null) return null;
          payloadSize = size;
      }
    }
    // 确认完整遍历至 RIFF 尾界且音频载荷按整帧（blockAlign）对齐。
    if (position !== end || !byteRate || payloadSize === null || payloadSize % blockAlign) return null;
    return Math.round(payloadSize / byteRate);
  } finally {
    await file.close();
  }
}
