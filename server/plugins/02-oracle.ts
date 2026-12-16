// Nitro Oracle 数据库接入与后台周期任务插件（前缀 02-）。
// 职责：
// 1. 为每个请求按需提供 event.context.getOracleConnection（除全局搜索外自动装配 Oracle 查询缓存代理）；
// 2. 启动通话历史持久化工作协程，以及过期封禁清扫、定时帖子草稿发布两个带防重入保护的后台定时任务；
// 3. 在 Nitro 关闭阶段停止定时器、等待在途任务与 worker 完成并安全释放 Oracle 连接池。
import { searchRequestKey } from '../utils/global-search-context';
import { defineNitroPlugin } from '#imports';
import { startCallHistoryWorker } from '~/server/services/v2/call-history-worker';
import {
  closeOraclePool,
  getOracleConnection
} from '~/server/utils/oracle';
import { attachOracleQueryCache, attachOracleQueryCacheWithSource } from '~/server/utils/oracle-query-cache';
import { banExpiryIntervalMs, sweepExpiredBans } from '~/server/services/v2/moderation-ban-expiry';
import { postDraftSweepIntervalMs, sweepPostDrafts } from '~/server/services/v2/post-drafts';
import { logWarn } from '~/server/utils/logging';
import { getRedisClient } from '~/server/utils/redis';

export default defineNitroPlugin(nitroApp => {
  // 注入请求级连接工厂：全局搜索要求直连最新库状态，其余路由挂载按请求/Redis 协调的查询缓存包装器。
  nitroApp.hooks.hook('request', event => {
    Object.defineProperty(event.context, 'getOracleConnection', {
      get() {
        return async () => {
          const connection = await getOracleConnection();
          return searchRequestKey(event) ? connection : attachOracleQueryCache(event, connection);
        };
      },
      configurable: true
    });
  });

  // 启动通话历史异步落库 worker（具体是否启用由 worker 内部配置决定）。
  const stopCallHistoryWorker = startCallHistoryWorker();

  // 定时清扫已过期的审核封禁/禁言记录：通过 sweep 引用防止前一次清扫未结束时重叠触发；unref 避免阻塞进程退出。
  let sweep: Promise<void> | undefined;
  const interval = setInterval(() => {
    if (sweep) return;
    sweep = (async () => {
      const connection = await getOracleConnection();
      try { await sweepExpiredBans(connection); }
      finally { await connection.close(); }
    })().catch(() => logWarn('moderation:ban-expiry:unavailable', {}))
      .finally(() => { sweep = undefined; });
  }, banExpiryIntervalMs);
  interval.unref();

  // 定时扫描并发布到期的定时帖子草稿：复用带 Redis 缓存失效能力的查询包装器，确保发布后清除关联查询缓存。
  let publication: Promise<void> | undefined;
  const draftInterval = setInterval(() => {
    if (publication) return;
    publication = (async () => {
      const connection = await getOracleConnection();
      try {
        await sweepPostDrafts(attachOracleQueryCacheWithSource({redis: getRedisClient()}, connection));
      } finally { await connection.close(); }
    })().catch(() => logWarn('post-draft:sweep-unavailable', {}))
      .finally(() => { publication = undefined; });
  }, postDraftSweepIntervalMs);
  draftInterval.unref();

  // 优雅停机钩子：先停定时器，再等待所有在途后台任务与 worker 收尾，最后关闭 Oracle 连接池。
  nitroApp.hooks.hook('close', async () => {
    clearInterval(interval);
    clearInterval(draftInterval);
    await Promise.all([sweep, publication, stopCallHistoryWorker?.()]);
    await closeOraclePool();
  });
});
