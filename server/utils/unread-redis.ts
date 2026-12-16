// 未读摘要专用 Redis 短超时命令包装器：
// 在共享 Redis 客户端上发送单次命令并绑定 150ms 命令级超时，
// 既能在 Redis TCP 半开无响应时快速失败降级，又不修改共享客户端全局配置或中断其他并发请求。
import type Redis from 'ioredis';
import { Command } from 'ioredis';

// A connected socket can stop replying. Bound this individual command
// without changing the shared client's options or disconnecting other users.
/**
 * 通过独立 `ioredis.Command` 实例执行 `get` / `eval` / `publish` 命令并施加 150ms 硬超时限制。
 */
export function unreadRedisCommand(redis: Redis, name: 'get' | 'eval' | 'publish', args: string[]): Promise<unknown> {
  const command = new Command(name, args);
  command.setTimeout(150);
  redis.sendCommand(command);
  return command.promise;
}
