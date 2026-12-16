// AI 模型配置加载源与文件热重载管理模块。
// 负责从配置文件（`AI_MODEL_CONFIG_FILE`）或环境变量 JSON（`AI_MODEL_CONFIG_JSON`）读取不超过 64KB 的配置，
// 进行全层级 JSON 重复键扫描，并在文件热重载失败时保留最后一次合法的更高版本路由器。

import { open, stat } from 'node:fs/promises';
import { AiConfigurationError, AiModelRouter } from './model-configuration.ts';

// 配置文件或 JSON 环境变量允许的最大字节长度（64KB）。
const MAX_BYTES = 65536;
export { MAX_STORED_MODEL_REVISION } from './model-configuration.ts';

/** 解析模型配置 JSON 文本并扫描每一层对象键，拦截任意转义形式的重复键与孤立 UTF-16 代理对。 */
function parseModelConfigText(raw: string): AiModelRouter {
  const config: unknown = JSON.parse(raw);
  // Scan strings after syntax validation. Decoding each name also catches
  // duplicate names written with a different JSON escape.
  const objects: (Set<string> | null)[] = [];
  for (const match of raw.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]/gs)) {
    const [token] = match;
    if (token === '{') objects.push(new Set());
    else if (token === '[') objects.push(null);
    else if (token === '}' || token === ']') objects.pop();
    else {
      const value = JSON.parse(token) as string;
      if (!value.isWellFormed()) throw new AiConfigurationError('INVALID_CONFIGURATION');
      const object = objects.at(-1);
      if (!object) continue;
      let next = match.index! + token.length;
      while (/[ \t\r\n]/.test(raw[next] ?? '')) next++;
      // 仅当字符串后紧跟冒号时判定为对象属性名并进行同层去重检查。
      if (raw[next] !== ':') continue;
      if (object.has(value)) throw new AiConfigurationError('INVALID_CONFIGURATION');
      object.add(value);
    }
  }
  return new AiModelRouter(config);
}

/** 校验配置字节流大小与严格 UTF-8 编码，构建 `AiModelRouter` 并提取修订号。 */
export function parseModelConfigBytes(bytes: Buffer) {
  if (bytes.length > MAX_BYTES) throw new AiConfigurationError('INVALID_CONFIGURATION');
  try {
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const router = parseModelConfigText(raw);
    const revision = router.select('knowledge').configurationRevision;
    return { bytes, router, revision };
  } catch {
    // The caller receives a stable error without configuration contents.
  }
  throw new AiConfigurationError('INVALID_CONFIGURATION');
}

/** 以有界缓冲区（最多读 `MAX_BYTES + 1` 字节以检测超限）读取并解析常规模型配置文件。 */
export async function readModelConfigFile(path: string) {
  if (!(await stat(path)).isFile()) throw new AiConfigurationError('INVALID_CONFIGURATION');
  const file = await open(path, 'r');
  const buffer = Buffer.alloc(MAX_BYTES + 1);
  let offset = 0;
  try {
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
  } finally {
    await file.close();
  }
  return parseModelConfigBytes(buffer.subarray(0, offset));
}

/** 带 1 秒节流与并发去重的文件热加载器，仅在配置文件版本号严格递增时切换活跃路由器。 */
class ModelFile {
  readonly path: string;
  private nextCheck = 0;
  private active?: AiModelRouter;
  private revision = 0;
  private pending?: Promise<void>;

  constructor(path: string) {
    this.path = path;
  }

  /** 返回当前活跃的模型路由器；距上次探测超过 1 秒时触发单飞（single-flight）异步重载。 */
  async load(): Promise<AiModelRouter> {
    const now = performance.now();
    if (!this.pending && now >= this.nextCheck) {
      this.nextCheck = now + 1000;
      this.pending = this.reload().finally(() => { this.pending = undefined; });
    }
    await this.pending;
    if (!this.active) throw new AiConfigurationError('INVALID_CONFIGURATION');
    return this.active;
  }

  /** 重新读取配置文件，仅当新修订号大于当前已加载修订号时替换内存快照。 */
  private async reload(): Promise<void> {
    try {
      const { router, revision } = await readModelConfigFile(this.path);
      if (revision > this.revision) {
        this.active = router;
        this.revision = revision;
      }
    } catch {
      // A failed read or validation preserves the last complete revision.
    }
  }
}

let fileSource: ModelFile | undefined;

/**
 * 获取当前生效的 `AiModelRouter` 实例：
 * 未显式传入 JSON 字符串且配置了 `AI_MODEL_CONFIG_FILE` 时走带缓存热重载的文件源，否则解析显式参数或 `AI_MODEL_CONFIG_JSON`。
 */
export async function configuredModelRouter(configuration?: string): Promise<AiModelRouter> {
  const path = process.env.AI_MODEL_CONFIG_FILE;
  if (configuration === undefined && path) {
    if (fileSource?.path !== path) fileSource = new ModelFile(path);
    return fileSource.load();
  }
  const raw = configuration ?? process.env.AI_MODEL_CONFIG_JSON;
  if (!raw || Buffer.byteLength(raw, 'utf8') > MAX_BYTES) throw new AiConfigurationError('INVALID_CONFIGURATION');
  try {
    return parseModelConfigText(raw);
  } catch {
    throw new AiConfigurationError('INVALID_CONFIGURATION');
  }
}
