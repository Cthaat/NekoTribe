/**
 * 知识库同步守护进程（watch）状态持久化读写模块。
 * 在 `<activePath>.sync-status.json` 中记录当前阶段、调度时间与最近一次同步结果，
 * 供 CLI `watch-status` 与内部 `/ready?detail=1` 探针进行结构化观测。
 */
import { readFile } from 'node:fs/promises';
import { writeJson } from './lifecycle.mjs';

// 允许的守护阶段与终态结果白名单，以及毫秒时间戳校验辅助函数
const phases = new Set(['syncing', 'pruning', 'waiting', 'stopped']);
const outcomes = new Set(['updated', 'unchanged', 'failed', 'cancelled']);
const timestamp = value => Number.isSafeInteger(value) && value > 0;
const optionalTimestamp = value => value === null || timestamp(value);

/** 计算激活配置对应的伴生同步状态文件路径。 */
function statusPath(activePath) {
  if (!activePath) throw Error('ACTIVE_PROFILE_REQUIRED');
  return `${activePath}.sync-status.json`;
}

/** 读取并严格校验守护状态文件（限制 2KB UTF-8 JSON）；文件不存在时返回 undefined，结构损坏时抛出 SYNC_STATUS_INVALID。 */
export async function readWatchStatus(activePath) {
  const path = statusPath(activePath);
  let bytes;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    if (bytes.length > 2048) throw Error();
    const state = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes));
    const {version, phase, updatedAt, attemptedAt, nextAt, lastSuccessAt, lastFinishedAt, lastOutcome} = state;
    // 强制状态不变量：lastFinishedAt 与 lastOutcome 成对存在，waiting 阶段必须且仅该阶段有 nextAt
    if (version !== 1 || !phases.has(phase) || !timestamp(updatedAt) || !timestamp(attemptedAt) ||
        !optionalTimestamp(nextAt) || !optionalTimestamp(lastSuccessAt) || !optionalTimestamp(lastFinishedAt) ||
        (lastFinishedAt === null) !== (lastOutcome === null) ||
        (phase === 'waiting') !== (nextAt !== null) || (lastOutcome !== null && !outcomes.has(lastOutcome))) {
      throw Error();
    }
    return {version, phase, updatedAt, attemptedAt, nextAt, lastSuccessAt, lastFinishedAt, lastOutcome};
  } catch {
    throw Error('SYNC_STATUS_INVALID');
  }
}

/** 附带版本号与当前时间戳原子写入守护状态文件。 */
export async function writeWatchStatus(activePath, state) {
  await writeJson(statusPath(activePath), {version:1, ...state, updatedAt:Date.now()});
}
