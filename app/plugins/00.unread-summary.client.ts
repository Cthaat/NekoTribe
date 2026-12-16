/**
 * 客户端全局未读汇总（unread summary）协调插件。
 *
 * 职责与核心流程：
 * - 文件名 `00.` 前缀保证在实时通信插件之前执行，提前将 `app.$config.public` 包装为响应式对象以监听运行时后端配置变化；
 * - 为当前登录账号、API 后端与实时 Socket 所有者维护唯一代次（`generation`）的 `createUnreadReader` 轮询控制器，并将结果写入 `useUnreadSummaryView`；
 * - 综合监听账号身份变更（`authQueueFor`）、业务接口权限/退群回执（`unreadAccessObservers`）、WebSocket `unread_summary_invalidated` 事件、连接重建/恢复以及标签页前后台切换（`visibilitychange`）；
 * - 向 Nuxt 上下文提供 `$refreshUnreadSummary`，并在应用卸载时彻底释放定时器、订阅与观察者。
 */
import { reactive, watch } from 'vue';
import { apiFetch } from '@/composables/useApi';
import { useRealtimeSocket } from '@/composables/useRealtimeSocket';
import { useUnreadSummaryView } from '@/composables/useUnreadSummaryView';
import { authQueueFor } from '@/services/auth-request-queue';
import { unreadAccessObservers } from '@/services/unread-access';
import { createUnreadReader, unreadEnvelope } from '@/services/unread-summary';
import { usePreferenceStore } from '@/stores/user';
import { resolveApiBaseUrl, resolveRealtimeUrl } from '@/utils/apiBase';

export default defineNuxtPlugin(app => {
  // 仅当公共运行时开关显式开启时启用未读汇总同步
  if (String(app.$config.public.unreadSummaryEnabled) !== 'true') return;
  // Nuxt hydrates public runtime config as plain data. Observe in-app backend changes
  // before the shared realtime client binds its owner to these endpoints.
  // Nuxt 脱水后的 public 运行时配置为普通对象；转为响应式以便在共享实时客户端绑定端点前捕获应用内后端切换
  app.$config.public = reactive(app.$config.public);
  const preferences = usePreferenceStore();
  const auth = authQueueFor(app);
  const realtime = useRealtimeSocket();
  const view = useUnreadSummaryView();
  // 仅在页面处于前台可见状态时拉取/调度未读数据，减少后台标签页无效请求
  const visible = () => document.visibilityState === 'visible';
  let reader: ReturnType<typeof createUnreadReader> | undefined;
  // 递增代次号，用于在微任务合并重建期间淘汰已过期的创建任务
  let generation = 0;

  /**
   * 销毁旧的未读读取器并在微任务中按最新归属上下文重建。
   *
   * @param reconcile 为 true 时立即发起一次全量对账刷新；为 false 时仅按默认周期延后调度（用于刚建立连接避免瞬时重复请求）。
   */
  function reset(reconcile = true) {
    reader?.dispose();
    reader = undefined;
    const current = ++generation;
    // Account and socket observers can fire several times in one store update.
    // Clear synchronously on each transition; issue only its final owner's GET.
    // 单次状态变更可能同步触发多个观察者；先同步清空旧读取器，再在微任务里仅为最终归属方发起一次 GET
    queueMicrotask(() => {
      if (generation !== current || !preferences.isLoggedIn || auth.isIdentityChanging) return;
      reader = createUnreadReader(async signal => {
        // 在 Nuxt 实例上下文内调用 apiFetch，并禁用缓存以确保拿到最新未读快照
        const response = await app.runWithContext(() => apiFetch<unknown>('/api/v2/sync/unread-summary', {
          method: 'GET', cache: 'no-store', signal
        }));
        // 使用 Zod 严格校验响应信封结构，过滤不合规数据
        return unreadEnvelope.parse(response).data;
      }, value => { view.value = value; }, visible);
      if (reconcile) void reader.refresh();
      else reader.schedule();
    });
  }

  /**
   * 账号或 API 后端归属变化时重新绑定业务访问回执观察者并重置读取器。
   * 保证旧账号尚未完成的 403/退群回执不会错误触发新账号的失效刷新。
   */
  function resetOwner() {
    unreadAccessObservers.delete(app);
    if (preferences.isLoggedIn && !auth.isIdentityChanging) {
      // Business HTTP receipts belong to the account and API backend. A new
      // socket replaces the reader, while these receipts target its successor.
      // 业务 HTTP 回执绑定于账号与 API 后端维度：即使后续 Socket 重建替换了 reader，回调仍指向当前有效的新实例
      unreadAccessObservers.set(app, () => {
        if (reader) reader.invalidate();
        else reset();
      });
    }
    reset();
  }

  // 订阅实时通道的未读失效提示消息，触发非阻断式尽快刷新
  const unsubscribe = realtime.subscribe(message => {
    if (message.type === 'unread_summary_invalidated') reader?.hint();
  });
  // 监听认证身份切换队列通知（登录/登出/刷新归属变化）
  const stopAuth = auth.subscribe(resetOwner);
  // 同步监听当前用户 ID 或 API 基础地址变更，第一时间切换未读归属方
  const stopOwner = watch([
    () => preferences.preferences.user.id,
    () => resolveApiBaseUrl(app.$config.public)
  ], resetOwner, { flush: 'sync' });
  // 实时地址或 Socket 所有者版本变化时重建读取器以对齐实时事件源
  const stopSocketOwner = watch([
    () => resolveRealtimeUrl({ config: app.$config.public }),
    realtime.ownerRevision
  ], () => reset(), { flush: 'sync' });
  // 新连接建立时重建并走常规轮询调度，断线重连恢复时主动触发一次立即对账刷新
  const stopConnection = watch(realtime.connectionRevision, () => reset(false), { flush: 'sync' });
  const stopRecovery = watch(realtime.recoveryRevision, () => { void reader?.refresh(); }, { flush: 'sync' });
  // 页面从后台切回前台时立即补拉最新未读计数
  function foregroundChanged() {
    if (visible()) void reader?.refresh();
  }
  document.addEventListener('visibilitychange', foregroundChanged);
  resetOwner();
  // 应用卸载时推进代次使挂起微任务失效，并回收全部监听与读取器资源
  app.vueApp.onUnmount(() => {
    ++generation;
    stopAuth();
    stopOwner();
    stopSocketOwner();
    stopConnection();
    stopRecovery();
    unsubscribe();
    reader?.dispose();
    unreadAccessObservers.delete(app);
    document.removeEventListener('visibilitychange', foregroundChanged);
  });
  return { provide: { refreshUnreadSummary: () => reader?.refresh() } };
});
