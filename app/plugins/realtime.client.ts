/**
 * 客户端实时消息与系统通知桥接插件。
 *
 * 职责与核心流程：
 * - 订阅全局实时 Socket（`useRealtimeSocket`）推送的 `notification_created` 事件，按用户推送开关触发页内 Toast 与浏览器桌面通知；
 * - 为桌面通知点击回调绑定身份修订号（`identity.revision`）、Socket 所有者版本与用户 ID 快照，防止切换账号后误触旧通知跳转；
 * - 在页面回到前台、账号身份变更、Socket 所有者切换或应用卸载时及时关闭残留桌面通知，并单次提示实时通道不可用状态。
 */
import { watch } from 'vue';
import { toast } from 'vue-sonner';
import { usePreferenceStore } from '@/stores/user';
import { useRealtimeSocket } from '@/composables/useRealtimeSocket';
import { useAppLocaleController } from '@/composables/useAppLocale';
import { authQueueFor } from '@/services/auth-request-queue';
import { showDesktopNotification } from '@/utils/desktop-notifications';

/** 实时通道推送的“新通知创建”载荷结构。 */
interface NotificationCreatedData {
  notification: {
    title?: string;
    message?: string;
    type?: string;
  };
}

/** 运行时类型守卫：校验事件载荷中存在非空、非数组的 `notification` 对象。 */
function isNotificationCreatedData(
  data: Record<string, unknown> | undefined
): data is Record<string, unknown> & NotificationCreatedData {
  return (
    typeof data?.notification === 'object' &&
    data.notification !== null &&
    !Array.isArray(data.notification)
  );
}

export default defineNuxtPlugin(app => {
  const preferenceStore = usePreferenceStore();
  const realtime = useRealtimeSocket();
  const {t} = useAppLocaleController();
  const localePath = useLocalePath();
  const identity = authQueueFor(app);
  // 当前仍处于打开状态的桌面通知引用（新通知到达或状态切换时只保留最新一条）
  let desktopNotification: Notification | null = null;
  // 防止同一轮断连不可用周期内重复弹出“实时连接不可用”提示
  let reportedUnavailable = false;

  /** 关闭并清理当前持有的浏览器桌面通知实例。 */
  function closeDesktopNotification() {
    desktopNotification?.close();
    desktopNotification = null;
  }

  // 用户切回当前标签页时自动收起后台残留的桌面通知
  function closeWhenVisible() {
    if (document.visibilityState === 'visible') closeDesktopNotification();
  }
  document.addEventListener('visibilitychange', closeWhenVisible);
  // 登录态或身份切换开始时立即关闭旧身份的桌面通知
  const stopIdentity = identity.subscribe(closeDesktopNotification);

  // 订阅实时推送消息：过滤非通知事件、关闭推送设置或载荷格式不合法的消息
  const unsubscribe = realtime.subscribe(message => {
    if (
      message.type !== 'notification_created' ||
      !preferenceStore.preferences.push_notification_enabled ||
      !isNotificationCreatedData(message.data)
    ) {
      return;
    }

    const title =
      message.data.notification.title ||
      message.data.notification.type ||
      '新通知';
    toast.info(title, {
      description: message.data.notification.message
    });
    // 未登录或正处于登录/登出切换期时不再派生桌面通知，避免归属错乱
    if (!preferenceStore.isLoggedIn || identity.isIdentityChanging) return;
    // 捕获触发瞬间的身份与连接归属快照，供用户点击桌面通知时二次核验
    const userId = preferenceStore.preferences.user.id;
    const revision = identity.revision;
    const owner = realtime.ownerRevision.value;
    const type = message.data.notification.type;
    const nextDesktopNotification = showDesktopNotification({
      userId, type: typeof type === 'string' ? type : '', settings: preferenceStore.preferences,
      title: t('notifications.desktop.title'), body: t('notifications.desktop.body'),
      activate: () => {
        // 若点击时账号已切换、登出或 Socket 所有者已变更，忽略本次过期激活
        if (identity.revision !== revision || realtime.ownerRevision.value !== owner ||
            !preferenceStore.isLoggedIn || preferenceStore.preferences.user.id !== userId) return;
        window.focus();
        void app.runWithContext(() => navigateTo(localePath(`/user/${userId}/notifications`)));
      },
    });
    // 成功弹出新桌面通知后替换并关闭前一条，保持单通知槽位
    if (nextDesktopNotification) {
      closeDesktopNotification();
      desktopNotification = nextDesktopNotification;
    }
  });

  // 实时连接所有者变更（如切号/切后端）时重置不可用提示标记并关闭旧桌面通知
  const stopOwner = watch(realtime.ownerRevision, () => {
    reportedUnavailable = false;
    closeDesktopNotification();
  }, {flush: 'sync'});
  // 监听实时远端事件通道可用性：恢复连接后复位标记，进入不可用状态时仅提示一次
  const stopStatus = watch(realtime.remoteEvents, state => {
    if (state === 'connected') reportedUnavailable = false;
    if (state === 'unavailable' && !reportedUnavailable) {
      reportedUnavailable = true;
      toast.info(t('notifications.realtimeUnavailable'));
    }
  });

  // 应用卸载时释放全部订阅、DOM 监听、桌面通知并主动断开实时 Socket
  app.vueApp.onUnmount(() => {
    unsubscribe();
    stopIdentity();
    stopOwner();
    stopStatus();
    document.removeEventListener('visibilitychange', closeWhenVisible);
    closeDesktopNotification();
    realtime.disconnect();
  });
});
