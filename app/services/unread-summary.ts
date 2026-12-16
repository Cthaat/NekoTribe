/**
 * 未读汇总响应协议校验（Zod）与单归属周期轮询/失效状态机。
 *
 * 职责与核心流程：
 * - 定义 `/api/v2/sync/unread-summary` 的严格 Zod 信封校验器（6 项非负安全整数计数器 + 毫秒级 `updated_at`）；
 * - `createUnreadReader` 负责单账号/单后端/单连接代次的未读拉取调度：
 *   支持 15 秒请求硬超时、基于样本年龄动态对齐的 5 秒轮询、防过期死循环节流、实时提示排队补刷（`hint`）与强失效重置（`invalidate`）。
 */
import { z } from 'zod';

/** 未读计数字段的基础校验规则：非负安全整数。 */
const count = z.number().int().nonnegative().safe();
/** 未读汇总覆盖的六个业务维度计数器 schema 映射。 */
const counters = {
  notifications_unread: count,
  dm_unread: count,
  channel_unread: count,
  mentions_unread: count,
  group_invites_pending: count,
  moderation_pending: count
};
/** 未读汇总计数字段名列表，便于 UI 或测试遍历所有维度。 */
export const unreadFields = Object.keys(counters) as (keyof typeof counters)[];
/** `/api/v2/sync/unread-summary` 完整 JSON 信封的严格校验 schema（禁止多余字段）。 */
export const unreadEnvelope = z.object({
  code: z.literal(200),
  message: z.string(),
  data: z.object({ ...counters, updated_at: z.string().datetime({ precision: 3 }) }).strict(),
  meta: z.null()
}).strict();
/** 经 Zod 校验通过的未读汇总数据载荷类型。 */
export type UnreadSummary = z.infer<typeof unreadEnvelope>['data'];
/** 推送给前端视图层的未读状态快照：`stale=true` 表示最近一次同步失败且缓存已清空。 */
export interface UnreadView { summary: UnreadSummary | null; stale: boolean }

// One controller per signed-in account, backend and connection generation.
/**
 * 创建一个绑定于单一登录账号、后端地址与连接代次的未读汇总读取控制器。
 *
 * @param read 执行实际 HTTP 拉取并返回解析后 `UnreadSummary` 的异步函数（需响应 `AbortSignal`）。
 * @param publish 将最新未读视图状态同步到响应式容器（如 `useUnreadSummaryView`）的回调。
 * @param foreground 判断页面当前是否处于前台可见状态，后台状态暂停自动刷新与轮询。
 */
export function createUnreadReader(
  read: (signal: AbortSignal) => Promise<UnreadSummary>,
  publish: (view: UnreadView) => void,
  foreground: () => boolean
) {
  // 当前唯一在途请求的中止控制器，用于去重与主动取消
  let active: AbortController | undefined;
  // 标记在途请求期间是否收到过实时失效 hint，请求结束后需立刻补刷一次
  let followUp = false;
  // 记录是否已对过期样本执行过一次 0ms 立即复查，避免时钟偏差引发热循环
  let retriedExpiredSample = false;
  // 销毁标记：置 true 后阻断一切后续刷新、提示与定时器调度
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** 清除待触发的轮询定时器、中止在途请求并复位补刷标志。 */
  function cancel() {
    clearTimeout(timer);
    active?.abort();
    active = undefined;
    followUp = false;
  }

  /** 在未销毁且页面前台可见时，安排下一次延迟刷新（默认 5 秒）。 */
  function schedule(delay = 5000) {
    if (!disposed && foreground()) timer = setTimeout(refresh, delay);
  }

  /**
   * 立即发起一次未读汇总拉取并根据样本新鲜度计算下次调度间隔：
   * - 施加 15 秒硬超时兜底（通过 `Promise.race` 立即释放挂起）；
   * - 若在途期间收到 `hint()`（`followUp=true`），不发布可能已过时的本次结果，而是结束时立刻重拉；
   * - 若服务端样本年龄 >= 5 秒，首次立即复查，连续过期则节流至 1 秒；否则按剩余寿命扣减下次轮询延迟。
   */
  async function refresh() {
    if (disposed || !foreground()) return;
    cancel();
    const request = new AbortController();
    active = request;
    // Bound both transport and reconciliation, even during an auth refresh
    // or when the transport is slow to acknowledge cancellation.
    // 为传输层与鉴权刷新等待统一设置 15 秒硬截止时间，并通过竞速 Promise 确保取消即时生效
    const deadline = setTimeout(() => request.abort(), 15000);
    const aborted = new Promise<never>((_, reject) => {
      request.signal.onabort = () => reject(request.signal.reason);
    });
    let delay = 5000;
    try {
      const summary = await Promise.race([aborted, read(request.signal)]);
      // 若期间已被更新的请求或 invalidate 替代，直接丢弃旧响应
      if (request !== active) return;
      if (!followUp) publish({ summary, stale: false });
      const age = Date.now() - Date.parse(summary.updated_at);
      if (age >= 5000) {
        // Reconcile immediately once. Repeated expired samples (including a
        // device clock ahead of the server) must not create a hot loop.
        // 首次拿到超龄样本立即 0ms 复查一次；连续超龄（含设备时钟快于服务端）则退避为 1 秒防死循环
        delay = retriedExpiredSample ? 1000 : 0;
        retriedExpiredSample = true;
      } else {
        retriedExpiredSample = false;
        // 在样本有效期内按剩余存活时间对齐下次轮询点
        if (age >= 0) delay -= age;
      }
    } catch {
      // 仅当本请求仍为当前活跃请求且（未排队补刷或已明确中止超时）时，标记视图为过期错误态
      if (request === active && (!followUp || request.signal.aborted)) {
        publish({ summary: null, stale: true });
      }
    } finally {
      clearTimeout(deadline);
      request.signal.onabort = null;
      if (request === active) {
        active = undefined;
        // 在途期间收到了 hint 则立即补刷，否则按计算出的 delay 预约下轮轮询
        if (followUp) void refresh();
        else schedule(delay);
      }
    }
  }

  /**
   * 响应实时通道下发的未读失效提示：先清空当前显示以防展示失效红点，
   * 若已有在途请求则标记 `followUp` 等其结束后立刻重拉，否则立即发起刷新。
   */
  function hint() {
    if (disposed) return;
    // The hint has no category. It may reflect lost visibility in any field.
    // 失效提示不区分具体维度，可能意味着任意模块的可见性或未读已失效，故清空整份快照等待对账
    publish({ summary: null, stale: false });
    if (active) followUp = true;
    else void refresh();
  }

  /**
   * 强失效（如收到 403 失权或退群成功回执）：直接中止当前在途请求、清空视图并重新拉取最新状态。
   */
  function invalidate() {
    if (disposed) return;
    cancel();
    publish({ summary: null, stale: false });
    void refresh();
  }

  /** 永久销毁控制器：停止定时器、取消在途请求并清空视图快照。 */
  function dispose() {
    disposed = true;
    cancel();
    publish({ summary: null, stale: false });
  }
  return { refresh, schedule, hint, invalidate, dispose };
}
