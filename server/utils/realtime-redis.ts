// 基于 ioredis 的实时订阅传输层实现：
// 为 `realtime-subscription.ts` 提供一次性、快速失败、禁用离线队列与自动重连的 Redis Pub/Sub 连接，
// 将断线重连和频道对账完全交由上层状态机托管，并通过 30 秒 PING 心跳及时发现半开静默断连。
import Redis from 'ioredis';
import { resolveRedisOptions } from './redis-config';
import type { RealtimeTransport } from './realtime-subscription';

/**
 * 创建一个绑定独立 ioredis 连接的 `RealtimeTransport` 实例。
 * 每个实例仅支持单次 `connect` 生命周期，故障或 `close` 后不可复用。
 */
export function createRedisRealtimeTransport(): RealtimeTransport {
  // 关闭 ioredis 内置重连、自动重订阅与离线队列，避免底层隐式重试与上层状态机冲突
  const client = new Redis({
    ...resolveRedisOptions(),
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    autoResubscribe: false,
    autoResendUnfulfilledCommands: false,
    retryStrategy: () => null,
    commandTimeout: 1500,
    connectTimeout: 1500
  });
  let closed = false;
  let started = false;
  let onMessage: ((channel: string, raw: string) => void) | undefined;
  let onLost: (() => void) | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  // 统一收敛底层驱动错误文案，防止连接串或内部错误细节泄漏给上层
  const unavailable = () => new Error('Realtime subscription unavailable');
  const lost = () => { if (!closed) onLost?.(); };
  const message = (channel: string, raw: string) => {
    if (!closed && typeof channel === 'string' && typeof raw === 'string') onMessage?.(channel, raw);
  };
  // Error handling is installed before connect and never logs driver details.
  client.on('error', lost);
  client.on('close', lost);
  client.on('end', lost);
  client.on('message', message);
  return {
    async connect(received, disconnected) {
      if (closed || started) throw unavailable();
      started = true;
      onMessage = received;
      onLost = disconnected;
      try { await client.connect(); } catch { throw unavailable(); }
      if (closed || client.status !== 'ready') throw unavailable();
      // 启动 30 秒非阻塞心跳探活（pinging 防止慢响应时并发堆积 PING），失败立即触发断连回调
      let pinging = false;
      heartbeat = setInterval(() => {
        if (closed || pinging) return;
        pinging = true;
        void client.ping().catch(lost).finally(() => { pinging = false; });
      }, 30_000);
      heartbeat.unref?.();
    },
    async subscribe(channels) {
      if (closed) throw unavailable();
      try { await client.subscribe(...channels); } catch { throw unavailable(); }
      if (closed) throw unavailable();
    },
    async unsubscribe(channels) {
      if (closed) throw unavailable();
      try { await client.unsubscribe(...channels); } catch { throw unavailable(); }
      if (closed) throw unavailable();
    },
    close() {
      if (closed) return;
      closed = true;
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = undefined;
      onMessage = undefined;
      onLost = undefined;
      // 显式移除业务与断连监听器，仅保留 error 监听吸收晚到的底层事件，防止进程抛出 unhandled 'error'
      client.off('message', message);
      client.off('close', lost);
      client.off('end', lost);
      // Keep a no-op error listener for late driver events until client GC.
      try { client.disconnect(false); } catch { /* Already disconnected. */ }
    }
  };
}
