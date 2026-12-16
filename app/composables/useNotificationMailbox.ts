/**
 * 通知收件箱分页与实时同步控制器（app/composables/useNotificationMailbox.ts）
 * 职责：按类型、未读与回收站筛选条件拉取并按 ID 去重合并通知列表；
 * 订阅 WebSocket 通知事件与断线恢复版本号触发自动刷新，并通过认证修订号及实时连接归属版本号
 * 严格隔离账号切换期间的过期响应。
 */
import type { NotificationVM } from '@/types/notifications';
import { v2ListNotifications } from '@/services/notifications';
import { useRealtimeSocket } from '@/composables/useRealtimeSocket';
import { usePreferenceStore } from '@/stores/user';
import { useNuxtApp } from '#app';
import { authQueueFor } from '@/services/auth-request-queue';

/** 通知收件箱筛选参数 */
interface NotificationMailboxFilters {
  type: Ref<string>;
  unreadOnly: Ref<boolean>;
  showDeleted: Ref<boolean>;
  pageSize?: number;
}

/** 创建具备实时推送联动、断线自愈与跨账号隔离能力的通知邮箱状态控制器 */
export function useNotificationMailbox(
  filters: NotificationMailboxFilters
) {
  const preferenceStore = usePreferenceStore();
  const app = useNuxtApp();
  const queue = authQueueFor(app);
  const realtime = useRealtimeSocket();
  const page = ref(1);
  const pageSize = ref(filters.pageSize ?? 10);
  const notifications = shallowRef<NotificationVM[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const hasNext = ref(false);
  const seenIds = ref<Set<number>>(new Set());
  const lastQueryKey = ref('');
  // 触发收件箱刷新的一组服务端实时通知事件类型
  const realtimeEventTypes = new Set([
    'notification_created',
    'notification_read_status_updated',
    'notifications_read_status_updated',
    'notification_deleted',
    'notification_restored'
  ]);
  let unsubscribeRealtime: (() => void) | null = null;
  let stopRecovery: (() => void) | null = null;
  let requestVersion = 0;
  let disposed = false;

  /** 判断异常对象是否表示 401 未认证（兼容 statusCode、response.status 与业务 data.code） */
  function isUnauthorizedError(error: unknown): boolean {
    const candidate = error as {
      statusCode?: number;
      response?: { status?: number };
      data?: { code?: number };
    };
    return (
      candidate?.statusCode === 401 ||
      candidate?.response?.status === 401 ||
      candidate?.data?.code === 401
    );
  }

  /** 判断当前客户端环境、组件生命周期与登录态是否允许发起通知列表请求 */
  function canRequestNotifications(): boolean {
    return import.meta.client && !disposed && preferenceStore.isLoggedIn && !queue.isIdentityChanging;
  }

  /** 捕获当前认证与实时会话归属快照，返回校验函数供异步返回后确认未发生账号切换 */
  function captureOwner(): () => boolean {
    const authRevision = queue.revision;
    const owner = realtime.ownerRevision.value;
    return () => authRevision === queue.revision && owner === realtime.ownerRevision.value && canRequestNotifications();
  }

  /** 将当前多维筛选条件拼装为查询键，用于识别筛选变更并决定重置还是追加列表 */
  function makeQueryKey(): string {
    return `${filters.type.value}|${filters.unreadOnly.value}|${filters.showDeleted.value}`;
  }

  /** 拉取当前页通知：筛选变更或位于首页时重置列表，翻页时按 ID 去重追加，遇到 401 自动清理登录态 */
  async function refresh(): Promise<void> {
    const version = ++requestVersion;
    if (!canRequestNotifications()) {
      loading.value = false;
      error.value = import.meta.client ? '请先登录' : null;
      return;
    }

    loading.value = true;
    error.value = null;
    const sameOwner = captureOwner();
    const isCurrent = () => version === requestVersion && sameOwner();

    try {
      const currentKey = makeQueryKey();
      const isReset =
        currentKey !== lastQueryKey.value || page.value === 1;
      const result = await app.runWithContext(() => v2ListNotifications({
        type: filters.type.value,
        page: page.value,
        pageSize: pageSize.value,
        unreadOnly: filters.unreadOnly.value,
        showDeleted: filters.showDeleted.value
      }));
      // 仅在仍为最新请求且会话归属未变时合并结果，防止并发翻页或切号造成数据串台
      if (!isCurrent()) return;

      const items = isReset ? [] : [...notifications.value];
      const seen = isReset ? new Set<number>() : new Set(seenIds.value);
      for (const item of result.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
      lastQueryKey.value = currentKey;
      seenIds.value = seen;
      notifications.value = items;

      hasNext.value = result.hasNext;
    } catch (caught) {
      if (!isCurrent()) return;
      if (isUnauthorizedError(caught)) {
        error.value = '请先登录';
        preferenceStore.clearAuthState();
        return;
      }

      error.value =
        caught instanceof Error
          ? caught.message
          : '加载通知失败';
      if (page.value === 1) {
        notifications.value = [];
        seenIds.value = new Set();
      }
    } finally {
      if (version === requestVersion) loading.value = false;
    }
  }

  /** 递增页码触发下一页加载（由调用方或外层 watcher 驱动实际请求） */
  function loadNextPage(): void {
    if (loading.value || !hasNext.value) return;
    page.value += 1;
  }

  /** 回到首页刷新：若不在第一页则作废在途请求并复位 page=1，否则直接刷新 */
  function resetAndRefresh(): void {
    if (page.value !== 1) {
      requestVersion++;
      page.value = 1;
    }
    else if (canRequestNotifications()) void refresh();
  }

  // 仅在浏览器端挂载实时事件监听、断线恢复监听与账号切换重置逻辑
  if (import.meta.client) {
    onMounted(() => {
      unsubscribeRealtime = realtime.subscribe(message => {
        if (!canRequestNotifications()) return;
        if (realtimeEventTypes.has(message.type)) {
          resetAndRefresh();
        }
      });
      stopRecovery = watch(realtime.recoveryRevision, resetAndRefresh);
    });

    // 账号归属变化分两步处理：sync 阶段立刻清空旧账号数据与请求令牌，post 阶段再为新账号触发首屏刷新
    watch(realtime.ownerRevision, () => {
      requestVersion++;
      loading.value = false;
      notifications.value = [];
      seenIds.value = new Set();
      lastQueryKey.value = '';
      error.value = null;
      hasNext.value = false;
      page.value = 1;
    }, {flush: 'sync'});
    watch(realtime.ownerRevision, resetAndRefresh, {flush: 'post'});

    onBeforeUnmount(() => {
      disposed = true;
      requestVersion++;
      stopRecovery?.();
      unsubscribeRealtime?.();
      unsubscribeRealtime = null;
    });
  }

  return {
    page,
    pageSize,
    notifications,
    loading,
    error,
    hasNext,
    captureOwner,
    refresh,
    loadNextPage,
    resetAndRefresh
  };
}
