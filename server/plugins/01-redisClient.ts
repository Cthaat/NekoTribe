// Nitro Redis 客户端生命周期插件（前缀 01-）。
// 维护两套连接角色：
// 1. 常规单例客户端（挂在 event.context.redis）：面向通用缓存与业务读写，开启惰性连接；
// 2. 快速失败配额客户端（挂在 event.context.aiQuotaRedis）：禁用离线队列与重试并设定 2 秒超时，供限流与 AI 配额在 Redis 抖动时迅速判定不可用。
import { defineNitroPlugin } from '#imports';
import type { H3Event } from 'h3';
import Redis from 'ioredis';
import { resolveRedisOptions } from '../utils/redis-config';
import {
  logError,
  logInfo,
  serializeLogError
} from '~/server/utils/logging';

// 1. 在插件的顶层作用域定义一个变量，它将作为我们的单例（Singleton）容器。
//    初始值为 null，表示还没有创建实例。
let redisInstance: Redis | null = null;

interface RedisEventContext {
  redis?: Redis;
}

/**
 * 这是一个获取Redis实例的函数。
 * 它采用了单例模式，确保在整个应用的生命周期中，只创建一个Redis连接。
 */
function getRedisInstance(): Redis {
  // 2. 检查实例是否已经存在。
  if (!redisInstance) {
    // 如果不存在，才执行创建逻辑。
    logInfo('redis', {
      event: 'client:create',
      lazyConnect: true
    });

    // 3. 创建新的 Redis 实例。
    redisInstance = new Redis({
      ...resolveRedisOptions(),
      // --- 这是至关重要的选项！ ---
      // lazyConnect: true 告诉 ioredis 不要立即连接，
      // 而是在第一条命令被发送时才建立连接。
      // 这完美地配合了我们的惰性加载模式。
      lazyConnect: true
    });

    redisInstance.on('error', err => {
      logError('redis', {
        event: 'client:error',
        error: serializeLogError(err)
      });
    });
    redisInstance.on('connect', () => {
      logInfo('redis', {
        event: 'client:connect'
      });
    });
  }

  // 4. 返回（已存在的或新创建的）实例。
  return redisInstance;
}

// 插件初始化入口：预热常规连接与配额专用连接，注册关闭断开钩子，并在每次请求时注入上下文属性。
export default defineNitroPlugin(nitroApp => {
  const redis = getRedisInstance();
  // 限流与 AI 配额专用客户端：关闭离线队列与重发、2 秒快速超时，防止 Redis 故障拖慢关键接口。
  const quotaRedis = new Redis({
    ...resolveRedisOptions(),
    lazyConnect: true,
    enableOfflineQueue: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
    connectTimeout: 2000,
    commandTimeout: 2000
  });
  quotaRedis.connect().catch(() => {});
  nitroApp.hooks.hook('close', () => quotaRedis.disconnect());
  redis.connect().catch(err => {
    logError('redis', {
      event: 'client:connect:failed',
      error: serializeLogError(err)
    });
  });

  // 为每个 HTTP 请求注入 aiQuotaRedis 与惰性 getter 形式的 redis 客户端。
  nitroApp.hooks.hook('request', (event: H3Event) => {
    event.context.aiQuotaRedis = quotaRedis;
    Object.defineProperty(
      event.context as RedisEventContext,
      'redis',
      {
        get() {
          return getRedisInstance();
        },
        configurable: true
      }
    );
  });
});
