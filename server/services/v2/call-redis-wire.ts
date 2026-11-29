import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type Redis from 'ioredis';
import settings from '../../../specifications/requirements/webrtc-calls.json';
import { logWarn } from '~/server/utils/logging';
import { getRedisClient } from '~/server/utils/redis';
import { isCallId, isCallMode } from './call-history-values';
import { decodeCallTerminal } from './call-terminal-fact';

const prefix = settings.redis_key_prefix;
const queueKeys = {
  deadlines: prefix + 'history:v1:deadlines',
  terminal: prefix + 'history:v1:terminal',
  pending: prefix + 'history:v1:pending'
} as const;
const callKey = (id: string) => prefix + 'call:' + id;
const userKey = (id: number) => prefix + 'user:' + id;
const contractBlob = '79b7b55e58be9a408eb47bd2185da040d0b16889';
const expectedStages = new Set(['ringing', 'await_offer', 'await_answer', 'connected']);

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

export interface DurableTransition {
  action: string;
  callId: string;
  conversationId: number;
  actorId: number;
  peerId: number;
  clientId: string;
  connectionId: string;
  mode?: 'voice' | 'video';
}

export function durableCallsRequested(): boolean {
  return process.env.NEKO_NUXT_CALL_PERSISTENCE_DRAFT === '1';
}

let checkedScript: string | undefined;
function authorityScript(): string {
  if (checkedScript) return checkedScript;
  const path = process.env.NEKO_NUXT_CALL_REDIS_LUA_FILE;
  if (process.env.NEKO_NUXT_CALL_HISTORY_DRAFT !== '1' ||
      process.env.NEKO_NUXT_CALL_REDIS_DURABILITY !== 'verified' || !path || !isAbsolute(path)) {
    throw new Error('Durable call history configuration unavailable');
  }
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > 16384) throw new Error('Invalid durable call script file');
  const bytes = readFileSync(path);
  const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  if (blob !== contractBlob) throw new Error('Unexpected durable call protocol version');
  checkedScript = bytes.toString('utf8');
  return checkedScript;
}

function redisClient(): Redis {
  const redis = getRedisClient();
  if (!redis || redis.status !== 'ready') throw new Error('Call state unavailable');
  return redis;
}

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

function parseId(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() !== value || !/^[1-9][0-9]*$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

function decodeDurableCall(raw: string): DurableCall | null {
  if (!raw || raw.length > 4096) return null;
  try {
    const value = JSON.parse(raw);
    if (!value || value.history_v1 !== true || !isCallId(value.call_id) ||
        !parseId(value.conversation_id) || !parseId(value.caller_id) || !parseId(value.callee_id) ||
        value.caller_id === value.callee_id || !isCallMode(value.mode) || !isCallId(value.caller_client_id) ||
        typeof value.caller_connection !== 'string' || !value.caller_connection || value.caller_connection.length > 256 ||
        !expectedStages.has(value.stage) || !Number.isSafeInteger(value.deadline) || value.deadline <= 0) return null;
    if (value.stage !== 'ringing' && (!isCallId(value.callee_client_id) ||
        typeof value.callee_connection !== 'string' || !value.callee_connection || value.callee_connection.length > 256)) {
      return null;
    }
    return value as DurableCall;
  } catch { return null; }
}

const redisCallNow = `
local t=redis.call('TIME')
local now=tostring(tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000))
`;
const readProofLua = redisCallNow + `
return {redis.call('GET',KEYS[1]) or '',redis.call('HGET',KEYS[2],ARGV[1]) or '',now}`;

async function readProof(id: string) {
  const result = await evalCall(readProofLua, [callKey(id), queueKeys.terminal], [id]);
  if (!Array.isArray(result) || result.length !== 3 || result.some(value => typeof value !== 'string')) {
    throw new Error('Invalid durable call evidence');
  }
  const [raw, terminal, clock] = result as string[];
  const now = parseId(clock);
  const call = raw ? decodeDurableCall(raw) : null;
  if (!now || (raw && (!call || call.call_id !== id))) throw new Error('Invalid durable call identity');
  return { call, now, terminal: terminal ?? '' };
}

function transitionMatches(call: DurableCall, step: DurableTransition): boolean {
  const actor = String(step.actorId);
  const peer = String(step.peerId);
  return call.call_id === step.callId && call.conversation_id === String(step.conversationId) &&
    ((call.caller_id === actor && call.callee_id === peer) || (call.caller_id === peer && call.callee_id === actor));
}

function checkedTransition(result: unknown, step: DurableTransition) {
  if (!Array.isArray(result) || result.length !== 3 || result.some(value => typeof value !== 'string')) {
    throw new Error('Invalid durable call response');
  }
  const [status, entry, clock] = result as [string, string, string];
  if (!parseId(clock)) throw new Error('Invalid durable call clock');
  if (status === 'ok' || status === 'timeout') {
    const call = decodeDurableCall(entry);
    if (!call || !transitionMatches(call, step)) throw new Error('Invalid durable call identity');
    return { status, call };
  }
  const refused = ['busy', 'invalid_state', 'not_found', 'forbidden', 'unavailable'];
  if (!refused.includes(status) || entry) throw new Error('Unexpected durable call result');
  return { status, call: null };
}

export async function runDurableTransition(step: DurableTransition) {
  const script = authorityScript();
  try {
    const result = await evalCall(script,
      [callKey(step.callId), userKey(step.actorId), userKey(step.peerId), queueKeys.deadlines, queueKeys.terminal, queueKeys.pending],
      [step.action, step.callId, String(step.conversationId), String(step.actorId), String(step.peerId),
        step.clientId, step.connectionId, step.mode ?? '', String(settings.ring_ms), String(settings.active_ms)]);
    return checkedTransition(result, step);
  } catch {
    const evidence = await readProof(step.callId);
    const { call, now, terminal } = evidence;
    if (step.action === 'invite' && !terminal && call && transitionMatches(call, step) &&
        call.caller_id === String(step.actorId) && call.caller_connection === step.connectionId &&
        call.caller_client_id === step.clientId && call.mode === step.mode &&
        call.stage === 'ringing' && call.deadline > now) return { status: 'ok', call };
    const fact = decodeCallTerminal(terminal);
    logWarn(fact?.callId === step.callId ? 'calls:durable-terminal-recovered' : 'calls:transition-unverified', {});
    throw new Error('Durable call transition unconfirmed');
  }
}

export async function currentDurableCall(id: string) {
  authorityScript();
  const { call, now, terminal } = await readProof(id);
  return call && !terminal && call.deadline > now ? call : null;
}

const scanCallWorkLua = redisCallNow + `
local page=redis.call('ZSCAN',KEYS[1],ARGV[1],'COUNT',32)
local due={}
for i=1,#page[2],2 do
 if tonumber(page[2][i+1])<=tonumber(now) then table.insert(due,page[2][i]) end
end
return {page[1],due}`;

export async function scanCallWork(kind: 'deadlines' | 'pending', cursor: string) {
  authorityScript();
  const result = await evalCall(scanCallWorkLua, [queueKeys[kind]], [cursor]);
  if (!Array.isArray(result) || result.length !== 2 || typeof result[0] !== 'string' ||
      !/^\d+$/.test(result[0]) || !Array.isArray(result[1]) || result[1].some(value => typeof value !== 'string')) {
    throw new Error('Invalid durable call scan');
  }
  return { cursor: result[0], ids: result[1] as string[] };
}

const claimCallFactLua = `
local score=redis.call('ZSCORE',KEYS[2],ARGV[1])
local raw=redis.call('HGET',KEYS[1],ARGV[1])
if not score and not raw then return {'',''} end
if not score and raw=='done' then return {'',''} end
return {raw or '',score or ''}`;
const ackCallFactLua = `
local current=redis.call('HGET',KEYS[1],ARGV[1])
local score=redis.call('ZSCORE',KEYS[2],ARGV[1])
if current=='done' and not score then return 2 end
if current~=ARGV[2] or not score then return 0 end
redis.call('HSET',KEYS[1],ARGV[1],'done')
redis.call('ZREM',KEYS[2],ARGV[1])
return 1`;

export async function claimCallFact(id: string) {
  const result = await evalCall(claimCallFactLua, [queueKeys.terminal, queueKeys.pending], [id]);
  if (!Array.isArray(result) || result.length !== 2 || result.some(value => typeof value !== 'string')) {
    throw new Error('Invalid durable call claim');
  }
  const [raw, score] = result as [string, string];
  if (!raw && !score) return null;
  const fact = decodeCallTerminal(raw);
  if (!fact || fact.callId !== id || fact.endedMs !== parseId(score)) throw new Error('Unverified durable call fact');
  return { fact, raw };
}

export async function ackCallFact(id: string, raw: string) {
  const result = await evalCall(ackCallFactLua, [queueKeys.terminal, queueKeys.pending], [id, raw]);
  if (result !== 1 && result !== 2) throw new Error('Durable call ACK not confirmed');
}

export async function recoverCallDeadline(id: string) {
  const { call, terminal } = await readProof(id);
  if (!call) {
    if (terminal) return null;
    throw new Error('No authoritative call behind deadline');
  }
  const actorId = parseId(call.caller_id);
  const peerId = parseId(call.callee_id);
  const conversationId = parseId(call.conversation_id);
  if (!actorId || !peerId || !conversationId) throw new Error('Invalid durable call deadline identity');
  const result = await runDurableTransition({
    action: 'recover', callId: id, actorId, peerId, conversationId,
    clientId: call.caller_client_id, connectionId: call.caller_connection
  });
  return result.status === 'timeout' ? result.call : null;
}
