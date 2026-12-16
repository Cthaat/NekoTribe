/**
 * WebRTC 持久化通话的 Redis Lua 协议适配层（v2）。
 * 负责加载并按 Git blob SHA-1 指纹校验共享的权威 Lua 状态机脚本，以原子方式驱动通话状态流转、
 * 读取故障恢复证据，并向 `call-history-worker.ts` 提供到期扫描、终态认领（claim）与确认（ack）接口。
 * 所有 Redis Lua 执行均附带 1.5 秒超时保护，防止网络抖动拖挂信令与后台轮询。
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type Redis from 'ioredis';
import settings from '../../../specifications/requirements/webrtc-calls.json';
import { logWarn } from '~/server/utils/logging';
import { getRedisClient } from '~/server/utils/redis';
import { isCallId, isCallMode } from './call-history-values';
import { decodeCallTerminal, exactCallWireId } from './call-terminal-fact';

const prefix = settings.redis_key_prefix;
/** 持久化通话历史在 Redis 中的三类协调键：超时集合、终态事实哈希、待落库集合。 */
const queueKeys = {
  deadlines: prefix + 'history:v1:deadlines',
  terminal: prefix + 'history:v1:terminal',
  pending: prefix + 'history:v1:pending'
} as const;
const callKey = (id: string) => prefix + 'call:' + id;
const userKey = (id: string) => prefix + 'user:' + id;
// #199 R4, shared original Lua bytes from Go #210.
/** 外部权威 Lua 脚本期望的 Git blob SHA-1 摘要，确保 Nuxt 端与 Go 端运行完全一致的状态机字节码。 */
const contractBlob = 'a78d67530750e5e7d74b9972bc2331209008b464';
/** 活跃通话允许处于的非终态阶段白名单。 */
const expectedStages = new Set(['ringing', 'await_offer', 'await_answer', 'connected']);

/** Redis 中存储的活跃持久化通话快照结构。 */
export interface DurableCall {
  call_id: string;
  conversation_id: string;
  caller_id: string;
  callee_id: string;
  mode: 'voice' | 'video';
  caller_client_id: string;
  caller_connection: string;
  callee_client_id?: string;
  callee_connection?: string;
  stage: string;
  deadline: number;
}

/** 提交给权威 Lua 脚本的单次通话状态流转参数。 */
export interface DurableTransition {
  action: string;
  callId: string;
  conversationId: string;
  actorId: string;
  peerId: string;
  clientId: string;
  connectionId: string;
  mode?: 'voice' | 'video';
}

/** 判断环境变量是否启用了持久化通话草稿模式。 */
export function durableCallsRequested(): boolean {
  return process.env.NEKO_NUXT_CALL_PERSISTENCE_DRAFT === '1';
}

let checkedScript: string | undefined;
/**
 * 加载并校验权威通话状态机 Lua 脚本（首次成功后进程内缓存）。
 * 强制核验持久化前置开关、绝对文件路径、16 KiB 文件大小上限以及 Git blob SHA-1 指纹，任一不符即拒绝运行。
 */
function authorityScript(): string {
  if (checkedScript) return checkedScript;
  const path = process.env.NEKO_NUXT_CALL_REDIS_LUA_FILE;
  if (process.env.NEKO_NUXT_CALL_HISTORY_DRAFT === '0' ||
      process.env.NEKO_NUXT_CALL_REDIS_DURABILITY !== 'verified' || !path || !isAbsolute(path)) {
    throw new Error('Durable call history configuration unavailable');
  }
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > 16384) throw new Error('Invalid durable call script file');
  const bytes = readFileSync(path);
  // 按 Git blob 头部格式计算 SHA-1，校验脚本字节与跨服务契约完全一致
  const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  if (blob !== contractBlob) throw new Error('Unexpected durable call protocol version');
  checkedScript = bytes.toString('utf8');
  return checkedScript;
}

/** 获取处于 `ready` 状态的共享 Redis 客户端，未就绪时立即抛错快速失败。 */
function redisClient(): Redis {
  const redis = getRedisClient();
  if (!redis || redis.status !== 'ready') throw new Error('Call state unavailable');
  return redis;
}

/** 执行 Redis Lua 脚本并附加 1.5 秒竞争超时，避免命令挂起阻塞信令或 Worker。 */
async function evalCall(script: string, keys: string[], args: string[]): Promise<unknown> {
  const redis = redisClient();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      redis.eval(script, keys.length, ...keys, ...args),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Call state deadline exceeded')), 1500);
        timer.unref();
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** 解析 Redis 返回的正毫秒时间戳文本为 JS 安全整数。 */
function parseMillis(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() !== value || !/^[1-9][0-9]*$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

/**
 * 严格反序列化并校验活跃通话快照 JSON。
 * 核验 `history_v1` 标记、主被叫不同、合法阶段及截止时间，且非响铃阶段必须已绑定被叫终端与连接标识。
 */
function decodeDurableCall(raw: string): DurableCall | null {
  if (!raw || raw.length > 4096) return null;
  try {
    const value = JSON.parse(raw);
    if (!value || value.history_v1 !== true || !isCallId(value.call_id) ||
        !exactCallWireId(value.conversation_id) || !exactCallWireId(value.caller_id, 10) || !exactCallWireId(value.callee_id, 10) ||
        value.caller_id === value.callee_id || !isCallMode(value.mode) || !isCallId(value.caller_client_id) ||
        typeof value.caller_connection !== 'string' || !value.caller_connection || value.caller_connection.length > 256 ||
        !expectedStages.has(value.stage) || !Number.isSafeInteger(value.deadline) || value.deadline <= 0) return null;
    // 离开 ringing 阶段表示已被接听，此时被叫 client_id 与连接标识不可为空
    if (value.stage !== 'ringing' && (!isCallId(value.callee_client_id) ||
        typeof value.callee_connection !== 'string' || !value.callee_connection || value.callee_connection.length > 256)) {
      return null;
    }
    return value as DurableCall;
  } catch { return null; }
}

/** Lua 片段：读取 Redis 服务端毫秒级时钟，避免多节点宿主机时钟漂移。 */
const redisCallNow = `
local t=redis.call('TIME')
local now=tostring(tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000))
`;
/** Lua 片段：在同一原子时刻读取活跃通话快照、终态记录与 Redis 当前毫秒时间。 */
const readProofLua = redisCallNow + `
return {redis.call('GET',KEYS[1]) or '',redis.call('HGET',KEYS[2],ARGV[1]) or '',now}`;

/** 原子读取指定 `call_id` 的活跃快照、终态证据及服务端时钟，并校验身份匹配。 */
async function readProof(id: string) {
  const result = await evalCall(readProofLua, [callKey(id), queueKeys.terminal], [id]);
  if (!Array.isArray(result) || result.length !== 3 || result.some(value => typeof value !== 'string')) {
    throw new Error('Invalid durable call evidence');
  }
  const [raw, terminal, clock] = result as string[];
  const now = parseMillis(clock);
  const call = raw ? decodeDurableCall(raw) : null;
  if (!now || (raw && (!call || call.call_id !== id))) throw new Error('Invalid durable call identity');
  return { call, now, terminal: terminal ?? '' };
}

/** 校验返回的通话快照在 `call_id`、`conversation_id` 及参与双方上与本次请求步骤完全一致。 */
function transitionMatches(call: DurableCall, step: DurableTransition): boolean {
  const { actorId: actor, peerId: peer } = step;
  return call.call_id === step.callId && call.conversation_id === step.conversationId &&
    ((call.caller_id === actor && call.callee_id === peer) || (call.caller_id === peer && call.callee_id === actor));
}

/** 解析并校验权威 Lua 状态机的三元组返回值 `[status, entry, clock]`。 */
function checkedTransition(result: unknown, step: DurableTransition) {
  if (!Array.isArray(result) || result.length !== 3 || result.some(value => typeof value !== 'string')) {
    throw new Error('Invalid durable call response');
  }
  const [status, entry, clock] = result as [string, string, string];
  if (!parseMillis(clock)) throw new Error('Invalid durable call clock');
  if (status === 'ok' || status === 'timeout') {
    const call = decodeDurableCall(entry);
    if (!call || !transitionMatches(call, step)) throw new Error('Invalid durable call identity');
    return { status, call };
  }
  const refused = ['busy', 'invalid_state', 'not_found', 'forbidden', 'unavailable'];
  if (!refused.includes(status) || entry) throw new Error('Unexpected durable call result');
  return { status, call: null };
}

/**
 * 通过权威 Lua 脚本原子推进通话状态。
 * 若主调用因网络或超时结果不明，则读取 Redis 证据尝试恢复：仅当 `invite` 请求已明确建立未超时的响铃快照时可视为成功，
 * 否则记录告警并抛出未确认错误，防止信令端出现假阳性状态。
 */
export async function runDurableTransition(step: DurableTransition) {
  const script = authorityScript();
  try {
    const result = await evalCall(script,
      [callKey(step.callId), userKey(step.actorId), userKey(step.peerId), queueKeys.deadlines, queueKeys.terminal, queueKeys.pending],
      [step.action, step.callId, step.conversationId, step.actorId, step.peerId,
        step.clientId, step.connectionId, step.mode ?? '', String(settings.ring_ms), String(settings.active_ms)]);
    return checkedTransition(result, step);
  } catch {
    // EVAL 结果不明时回查权威状态，区分“invite 实际已成功”与“已进入终态/状态未确认”
    const evidence = await readProof(step.callId);
    const { call, now, terminal } = evidence;
    if (step.action === 'invite' && !terminal && call && transitionMatches(call, step) &&
        call.caller_id === step.actorId && call.caller_connection === step.connectionId &&
        call.caller_client_id === step.clientId && call.mode === step.mode &&
        call.stage === 'ringing' && call.deadline > now) return { status: 'ok', call };
    const fact = decodeCallTerminal(terminal);
    logWarn(fact?.callId === step.callId ? 'calls:durable-terminal-recovered' : 'calls:transition-unverified', {});
    throw new Error('Durable call transition unconfirmed');
  }
}

/** 查询当前仍处于活跃且未过期、未进入终态的通话快照；否则返回 `null`。 */
export async function currentDurableCall(id: string) {
  authorityScript();
  const { call, now, terminal } = await readProof(id);
  return call && !terminal && call.deadline > now ? call : null;
}

/** Lua 片段：使用 ZSCAN 分页扫描有序集合，并在服务端过滤出分值小于等于当前 Redis 时间的到期项。 */
const scanCallWorkLua = redisCallNow + `
local page=redis.call('ZSCAN',KEYS[1],ARGV[1],'COUNT',32)
local due={}
for i=1,#page[2],2 do
 if tonumber(page[2][i+1])<=tonumber(now) then table.insert(due,page[2][i]) end
end
return {page[1],due}`;

/** 扫描 `deadlines` 或 `pending` 队列的一页，返回下一次游标与已到期的 `call_id` 列表。 */
export async function scanCallWork(kind: 'deadlines' | 'pending', cursor: string) {
  authorityScript();
  const result = await evalCall(scanCallWorkLua, [queueKeys[kind]], [cursor]);
  if (!Array.isArray(result) || result.length !== 2 || typeof result[0] !== 'string' ||
      !/^\d+$/.test(result[0]) || !Array.isArray(result[1]) || result[1].some(value => typeof value !== 'string')) {
    throw new Error('Invalid durable call scan');
  }
  return { cursor: result[0], ids: result[1] as string[] };
}

/** Lua 片段：原子读取 `pending` 分值与 `terminal` 原始载荷；若已完成（`done` 且无 pending）返回空对。 */
const claimCallFactLua = `
local score=redis.call('ZSCORE',KEYS[2],ARGV[1])
local raw=redis.call('HGET',KEYS[1],ARGV[1])
if not score and not raw then return {'',''} end
if not score and raw=='done' then return {'',''} end
return {raw or '',score or ''}`;
/** Lua 片段：仅当终态哈希字节仍与已落库字节一致且仍在 pending 集合时，标记 `'done'` 并移除待处理项（已 done 视为幂等成功返回 2）。 */
const ackCallFactLua = `
local current=redis.call('HGET',KEYS[1],ARGV[1])
local score=redis.call('ZSCORE',KEYS[2],ARGV[1])
if current=='done' and not score then return 2 end
if current~=ARGV[2] or not score then return 0 end
redis.call('HSET',KEYS[1],ARGV[1],'done')
redis.call('ZREM',KEYS[2],ARGV[1])
return 1`;

/**
 * 认领一条待持久化的通话终态事实：校验终态 JSON 结构、`call_id` 一致性以及 `endedMs` 与 `pending` 分值一致。
 * 已处理或已清理的条目返回 `null`。
 */
export async function claimCallFact(id: string) {
  const result = await evalCall(claimCallFactLua, [queueKeys.terminal, queueKeys.pending], [id]);
  if (!Array.isArray(result) || result.length !== 2 || result.some(value => typeof value !== 'string')) {
    throw new Error('Invalid durable call claim');
  }
  const [raw, score] = result as [string, string];
  if (!raw && !score) return null;
  const fact = decodeCallTerminal(raw);
  if (!fact || fact.callId !== id || fact.endedMs !== parseMillis(score)) throw new Error('Unverified durable call fact');
  return { fact, raw };
}

/** 在 Oracle 持久化提交成功后确认终态事实，采用原始字节 CAS 防止误确认被替换的记录。 */
export async function ackCallFact(id: string, raw: string) {
  const result = await evalCall(ackCallFactLua, [queueKeys.terminal, queueKeys.pending], [id, raw]);
  if (result !== 1 && result !== 2) throw new Error('Durable call ACK not confirmed');
}

/**
 * 恢复超过截止时间的通话：读取活跃快照并触发权威 `recover` 转换，仅在实际发生超时结束时返回通话快照供广播。
 */
export async function recoverCallDeadline(id: string) {
  const { call, terminal } = await readProof(id);
  if (!call) {
    // 活跃键已不存在但已有终态记录说明通话已先于扫描结束，安全跳过；两者皆无则异常保留排查
    if (terminal) return null;
    throw new Error('No authoritative call behind deadline');
  }
  const result = await runDurableTransition({
    action: 'recover', callId: id, actorId: call.caller_id,
    peerId: call.callee_id, conversationId: call.conversation_id,
    clientId: call.caller_client_id, connectionId: call.caller_connection
  });
  return result.status === 'timeout' ? result.call : null;
}
