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

  if (process.env.NEKO_INPROCESS_SWEEPERS === '0') {
    nitroApp.hooks.hook('close', async () => { await closeOraclePool(); });
    return;
  }

  const stopCallHistoryWorker = startCallHistoryWorker();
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

  nitroApp.hooks.hook('close', async () => {
    clearInterval(interval);
    clearInterval(draftInterval);
    await Promise.all([sweep, publication, stopCallHistoryWorker?.()]);
    await closeOraclePool();
  });
});
