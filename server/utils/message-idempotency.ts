import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type Redis from 'ioredis';
import type { V2ChatMessage } from '../../app/types/v2';

// Shared with Go chat_message_send.go. Both services store the message itself,
// not the outer HTTP envelope. Only the owner may finish or release a claim.
export const messageReceiptTtlMs = 15 * 60 * 1000;

export interface MessageIdempotencyStore {
  reserve(key: string, claim: string, ttlMs: number): Promise<string>;
  finish(key: string, claim: string, value: string, ttlMs: number): Promise<void>;
}

export function validMessageKey(key: string): boolean {
  return /^[A-Za-z0-9._:-]{1,128}$/.test(key);
}

function unavailable(): never {
  throw new Error('Message receipt unavailable');
}

export function memoryMessageStore(now: () => number = Date.now): MessageIdempotencyStore {
  const entries = new Map<string, { value: string; expires: number }>();
  return {
    async reserve(key, claim, ttlMs) {
      const time = now();
      const current = entries.get(key);
      if (current && current.expires > time) return current.value;
      if (entries.size >= 2048) {
        for (const [id, entry] of entries) if (entry.expires <= time) entries.delete(id);
        // Never evict a live claim to admit a new message.
        if (entries.size >= 2048) unavailable();
      }
      entries.set(key, { value: claim, expires: time + ttlMs });
      return claim;
    },
    async finish(key, claim, value, ttlMs) {
      const current = entries.get(key);
      if (!current || current.value !== claim || current.expires <= now()) unavailable();
      if (value) entries.set(key, { value, expires: now() + ttlMs });
      else entries.delete(key);
    }
  };
}

const reserveMessageLua = `local value = redis.call('GET', KEYS[1])
if value then return value end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return ARGV[1]`;

const finishMessageLua = `if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[2] == '' then
  redis.call('DEL', KEYS[1])
else
  redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
end
return 1`;

async function bounded<T>(operation: Promise<T>, timeout: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => { timer = setTimeout(reject, timeout); })
    ]);
  } catch {
    return unavailable();
  } finally {
    clearTimeout(timer);
  }
}

export function redisMessageStore(redis: Pick<Redis, 'eval'>): MessageIdempotencyStore {
  return {
    async reserve(key, claim, ttlMs) {
      const value = await redis.eval(reserveMessageLua, 1, key, claim, ttlMs);
      if (typeof value !== 'string') unavailable();
      return value;
    },
    async finish(key, claim, value, ttlMs) {
      const updated = await redis.eval(finishMessageLua, 1, key, claim, value, ttlMs);
      if (updated !== 1) unavailable();
    }
  };
}

const local = memoryMessageStore();
const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

export type MessageReservation =
  | { kind: 'conflict' }
  | { kind: 'replay'; message: V2ChatMessage }
  | { kind: 'owner'; finish: (message?: V2ChatMessage) => Promise<void>; deadline: number };

export async function reserveMessage(
  userId: number,
  channelId: number,
  idempotencyKey: string,
  raw: string,
  store: MessageIdempotencyStore = local
): Promise<MessageReservation> {
  if (!validMessageKey(idempotencyKey)) unavailable();
  const key = `neko:chat:send:v1:${userId}:${channelId}:${digest(idempotencyKey)}`;
  const hash = digest(raw);
  const claim = hash + ':pending:' + randomUUID();
  const until = Date.now() + 5000;
  for (let wait = 20; Date.now() < until; wait = Math.min(wait * 2, 200)) {
    const value = await bounded(store.reserve(key, claim, messageReceiptTtlMs), until - Date.now());
    if (value === claim) {
      return {
        kind: 'owner',
        deadline: Date.now() + 30000,
        async finish(message) {
          const receipt = message ? hash + ':done:' + JSON.stringify(message) : '';
          await bounded(store.finish(key, claim, receipt, messageReceiptTtlMs), 2000);
        }
      };
    }
    if (!/^[0-9a-f]{64}:/.test(value)) unavailable();
    if (!value.startsWith(hash + ':')) return { kind: 'conflict' };
    const prefix = hash + ':done:';
    if (value.startsWith(prefix)) {
      const message: V2ChatMessage = JSON.parse(value.slice(prefix.length));
      if (!message || message.channel_id !== channelId || message.author?.user_id !== userId ||
          !Number.isSafeInteger(message.message_id) || message.message_id < 1) unavailable();
      return { kind: 'replay', message };
    }
    if (!value.startsWith(hash + ':pending:')) unavailable();
    await delay(wait);
  }
  return unavailable();
}
