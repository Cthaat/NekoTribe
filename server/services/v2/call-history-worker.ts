import { getOracleConnection } from '~/server/utils/oracle';
import { logWarn } from '~/server/utils/logging';
import { isCallId } from '~/server/services/v2/call-history-values';
import { persistCallTerminal, sweepExpiredCallHistory } from '~/server/services/v2/call-history-persistence';
import {
  ackCallFact, claimCallFact, durableCallsRequested, recoverCallDeadline, scanCallWork
} from '~/server/services/v2/call-redis-wire';
import { relayDurableCallTimeout } from '~/server/services/v2/webrtc-socket';

export function startCallHistoryWorker(): (() => Promise<void>) | undefined {
  if (!durableCallsRequested()) return;

  const work = {
    deadlines: { cursor: '0', ids: [] as string[] },
    pending: { cursor: '0', ids: [] as string[] }
  };
  let running: Promise<void> | undefined;
  let lastSweep = 0;

  async function processWork(kind: keyof typeof work, action: (id: string) => Promise<void>) {
    const page = work[kind];
    if (!page.ids.length) {
      const next = await scanCallWork(kind, page.cursor);
      page.cursor = next.cursor;
      page.ids = next.ids;
    }
    for (const id of page.ids.splice(0, 16)) {
      try {
        if (!isCallId(id)) throw new Error('Invalid durable call work identifier');
        await action(id);
      } catch { logWarn('calls:durable-work-retained', { kind }); }
    }
  }

  async function tick() {
    await processWork('deadlines', async id => {
      const call = await recoverCallDeadline(id);
      if (call) await relayDurableCallTimeout(call);
    }).catch(() => logWarn('calls:deadline-scan-unavailable', {}));

    await processWork('pending', async id => {
      const entry = await claimCallFact(id);
      if (!entry) return;
      const connection = await getOracleConnection();
      try {
        connection.callTimeout = 2500;
        await persistCallTerminal(connection, entry.fact);
      }
      finally { await connection.close(); }
      await ackCallFact(id, entry.raw);
    }).catch(() => logWarn('calls:pending-scan-unavailable', {}));

    if (Date.now() - lastSweep >= 60_000) {
      lastSweep = Date.now();
      const connection = await getOracleConnection();
      try {
        connection.callTimeout = 2500;
        await sweepExpiredCallHistory(connection);
      }
      finally { await connection.close(); }
    }
  }

  const timer = setInterval(() => {
    if (running) return;
    running = tick().catch(() => logWarn('calls:history-worker-unavailable', {}))
      .finally(() => { running = undefined; });
  }, 1000);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
