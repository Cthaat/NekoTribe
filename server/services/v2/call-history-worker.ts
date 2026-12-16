/**
 * 持久化通话历史后台 Worker（v2）。
 * 在开启 `NEKO_NUXT_CALL_PERSISTENCE_DRAFT=1` 时以 1 秒节奏轮询 Redis 的 `deadlines` 与 `pending` 队列：
 * 1) 推进超时未响应/未结束通话的权威状态并向信令层广播超时；
 * 2) 按“先持久化 Oracle、再 ACK Redis”顺序消费终态事实，确保至少一次可靠落库；
 * 3) 每 60 秒触发一次过期历史与重放抑制记录的分批清理。
 */
import { getOracleConnection } from '~/server/utils/oracle';
import { logWarn } from '~/server/utils/logging';
import { isCallId } from '~/server/services/v2/call-history-values';
import { persistCallTerminal, sweepExpiredCallHistory } from '~/server/services/v2/call-history-persistence';
import {
  ackCallFact, claimCallFact, durableCallsRequested, recoverCallDeadline, scanCallWork
} from '~/server/services/v2/call-redis-wire';
import { relayDurableCallTimeout } from '~/server/services/v2/webrtc-socket';

/**
 * 启动持久化通话后台轮询任务并返回优雅停机回调；若未开启持久化开关则返回 `undefined`。
 * 定时器调用 `unref()` 避免阻止 Node 进程退出，内部通过 `running` 承诺防止前后 tick 并发重入。
 */
export function startCallHistoryWorker(): (() => Promise<void>) | undefined {
  if (!durableCallsRequested()) return;

  // 分别为超时恢复与终态落库维护独立的 ZSCAN 游标和本地待处理缓冲页
  const work = {
    deadlines: { cursor: '0', ids: [] as string[] },
    pending: { cursor: '0', ids: [] as string[] }
  };
  let running: Promise<void> | undefined;
  let lastSweep = 0;

  /**
   * 消费指定队列的一小批到期任务（单轮最多处理 16 个，避免长时间阻塞其他队列）。
   * 单个任务失败时仅记告警并保留在 Redis 中，待后续轮询重试。
   */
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

  /** 执行单轮后台调度：超时恢复 -> 终态落库并 ACK -> 周期性过期清理。 */
  async function tick() {
    // 1. 恢复超过截止时间的响铃/通话，并将超时事件透传给 WebRTC 信令连接
    await processWork('deadlines', async id => {
      const call = await recoverCallDeadline(id);
      if (call) await relayDurableCallTimeout(call);
    }).catch(() => logWarn('calls:deadline-scan-unavailable', {}));

    // 2. 消费待落库终态事实：严格保证 Oracle 事务提交成功后再调用 ackCallFact
    await processWork('pending', async id => {
      const entry = await claimCallFact(id);
      if (!entry) return;
      const connection = await getOracleConnection();
      try {
        // 为单次持久化限制 2.5s 数据库调用超时，防止慢查询拖死轮询周期
        connection.callTimeout = 2500;
        await persistCallTerminal(connection, entry.fact);
      }
      finally { await connection.close(); }
      await ackCallFact(id, entry.raw);
    }).catch(() => logWarn('calls:pending-scan-unavailable', {}));

    // 3. 每分钟触发一次过期历史与抑制表的分批清理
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
    // 上一轮仍在执行时直接跳过，保证单实例串行推进
    if (running) return;
    running = tick().catch(() => logWarn('calls:history-worker-unavailable', {}))
      .finally(() => { running = undefined; });
  }, 1000);
  timer.unref();
  // 返回关闭函数：停止后续调度并等待当前在途 tick 完成
  return async () => {
    clearInterval(timer);
    await running;
  };
}
