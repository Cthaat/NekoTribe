import type Redis from 'ioredis';
import { Command } from 'ioredis';

// A connected socket can stop replying. Bound this individual command
// without changing the shared client's options or disconnecting other users.
export function unreadRedisCommand(redis: Redis, name: 'get' | 'eval' | 'publish', args: string[]): Promise<unknown> {
  const command = new Command(name, args);
  command.setTimeout(150);
  redis.sendCommand(command);
  return command.promise;
}
