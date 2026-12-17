<!--
  用户通知收件箱页（/user/[id]/notifications）：
  - 借助 useNotificationMailbox 拉取分页通知流，并将后端 NotificationVM 适配映射为邮件式视图组件 Mail.vue 所需的 MailItem 模型。
  - 支持按通知类型、仅看未读与回收站状态筛选，以及单条/批量标记已读、删除、恢复等写操作。
  - 统一解析多类型通知（私信、群组邀请、群组帖评、普通帖评、关注、登录安全告警）的跳转目标、内容摘录与安全设备详情。
-->
<script setup lang="ts">
import Mail from '@/components/Mail.vue';
import { ref, watch, computed, onMounted } from 'vue';
import { useRoute } from 'vue-router';
import { toast } from 'vue-sonner';
import {
  v2BatchSetNotificationReadStatus,
  v2DeleteNotification,
  v2RestoreNotification,
  v2SetNotificationReadStatus
} from '@/services/notifications';
import { useNotificationMailbox } from '@/composables/useNotificationMailbox';
import type { NotificationVM } from '@/types/notifications';
import type { V2Json } from '@/types/v2';
import { groupNotificationQuery, isGroupCommentNotice, isGroupPostNotice } from '@/utils/group-notification-target';
import { notificationTargetId, postNotificationTarget } from '@/utils/post-notification-target';
import { formatSecurityMessage, parseUserAgent } from '@/utils/userAgent';
import type {
  MailDetailItem,
  MailItem,
  MailPreview
} from '@/components/mail/types';

const { t } = useAppLocale();
const route = useRoute();
const localePath = useLocalePath();
// 从路由查询参数恢复初始筛选条件（通知类型与仅看未读）
const type = ref<string>(
  (route.query.type as string) || 'all'
);
const unreadOnly = ref(
  (route.query.unreadOnly as string) === 'true'
);
const showDeleted = ref(false);
// 标记当前页已读批处理锁，防止重复提交
const markingListed = ref(false);

const mailbox = useNotificationMailbox({
  type,
  unreadOnly,
  showDeleted,
  pageSize: 10
});

onMounted(() => {
  mailbox.refresh();
});

// 筛选维度变更时回到第 1 页并重新拉取列表
watch([type, unreadOnly, showDeleted], () => {
  mailbox.resetAndRefresh();
});

// 翻页时加载对应分页数据
watch(
  mailbox.page,
  () => {
    mailbox.refresh();
  },
  { immediate: false }
);

/**
 * 统一封装通知写操作：
 * 先通过 captureOwner 锁定当前认证账号归属，请求返回后仅在会话未切换时刷新收件箱并弹出反馈；
 * 即使请求失败也会刷新列表，确保本地 UI 与服务端真实状态对齐。
 */
async function updateMailbox(change: () => Promise<unknown>, success?: string, failure?: string) {
  const sameOwner = mailbox.captureOwner();
  if (!sameOwner()) return;
  try {
    await change();
    if (!sameOwner()) return;
    mailbox.resetAndRefresh();
    if (success) toast.success(success);
  } catch {
    if (!sameOwner()) return;
    mailbox.resetAndRefresh();
    if (failure) toast.error(failure);
  }
}

/** 打开邮件详情时静默将该通知标记为已读 */
function handleReadMail(mailId: string) {
  return updateMailbox(() => v2SetNotificationReadStatus(Number(mailId), { read: true }));
}

/** 显式切换单条通知的已读/未读状态并给出 toast 反馈 */
function handleSetMailReadStatus({ mailId, read }: { mailId: string; read: boolean }) {
  return updateMailbox(
    () => v2SetNotificationReadStatus(Number(mailId), { read }),
    t(read ? 'notifications.mail.markReadSuccess' : 'notifications.mail.markUnreadSuccess'),
    t('notifications.mail.readFailed')
  );
}

/** 一键将当前账号下全部未读通知标记为已读 */
function handleMarkAllRead() {
  return updateMailbox(
    () => v2BatchSetNotificationReadStatus({ read: true }),
    t('notifications.mail.markAllReadSuccess'),
    t('notifications.mail.markAllReadFailed')
  );
}

/**
 * 批量标记当前列表中可见未读通知为已读：
 * - 回收站视图下禁用；
 * - 将传入 ID 与当前列表内“未读且未删除”的通知集合求交去重；
 * - 按每批 1000 条分片提交，并在每片前检查会话归属防止切号续发。
 */
async function handleMarkListedRead(mailIds: string[]) {
  if (showDeleted.value || markingListed.value) return;
  const allowed = new Set(mailbox.notifications.value.filter(item => !item.read && !item.deletedAt).map(item => item.id));
  const ids = [...new Set(mailIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0 && allowed.has(id)))];
  const sameOwner = mailbox.captureOwner();
  if (!ids.length || !sameOwner()) return;
  markingListed.value = true;
  try {
    for (let start = 0; start < ids.length && sameOwner(); start += 1000) {
      await v2BatchSetNotificationReadStatus({ read: true, notificationIds: ids.slice(start, start + 1000) });
    }
  } catch {
    if (sameOwner()) toast.error(t('notifications.mail.readFailed'));
  } finally {
    markingListed.value = false;
    if (sameOwner()) mailbox.resetAndRefresh();
  }
}

/** 手动触发收件箱重置并刷新 */
function handleRefresh() {
  mailbox.resetAndRefresh();
}

/** 响应 Mail 组件发出的筛选变更事件，交由上方 watcher 触发重置刷新 */
function handleFilterChange(filters: {
  type: string;
  unreadOnly: boolean;
  showDeleted: boolean;
}) {
  type.value = filters.type;
  unreadOnly.value = filters.unreadOnly;
  showDeleted.value = filters.showDeleted;
}

/** 软删除指定通知至回收站 */
function handleDeleteMail(mailId: string) {
  return updateMailbox(
    () => v2DeleteNotification(Number(mailId)),
    t('notifications.mail.deleteSuccess'),
    t('notifications.mail.deleteFailed')
  );
}

/** 从回收站恢复已删除的通知 */
function handleRestoreMail(mailId: string) {
  return updateMailbox(
    () => v2RestoreNotification(Number(mailId)),
    t('notifications.mail.restoreSuccess'),
    t('notifications.mail.restoreFailed')
  );
}

type NotificationMetadata = { [key: string]: V2Json };

/** 安全提取通知 metadata 字典，过滤 null、原始值与数组类型 */
function metadataRecord(
  notification: NotificationVM
): NotificationMetadata {
  const metadata = notification.metadata;
  if (
    metadata &&
    typeof metadata === 'object' &&
    !Array.isArray(metadata)
  ) {
    return metadata;
  }
  return {};
}

/** 安全读取 metadata 中的字符串值（数字与布尔值转为字符串，其余返回空串） */
function metadataString(
  metadata: NotificationMetadata,
  key: string
): string {
  const value = metadata[key];
  if (typeof value === 'string') return value;
  if (
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return String(value);
  }
  return '';
}

/** 安全解析 metadata 中的有限数值字段，非法值统一返回 null */
function metadataNumber(
  metadata: NotificationMetadata,
  key: string
): number | null {
  const value = metadata[key];
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value !== 'string') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 将通知类型码（兼容连字符）映射为本地化展示标签 */
function typeLabel(typeValue: string): string {
  const key = typeValue.replace(/-/g, '_');
  if (
    [
      'like',
      'comment',
      'retweet',
      'follow',
      'mention',
      'login_alert',
      'direct_message',
      'system',
      'group_invite'
    ].includes(key)
  ) {
    return t(`mail.types.${key}`);
  }
  return typeValue;
}

/** 将通知优先级映射为本地化标签 */
function priorityLabel(priority: string): string {
  if (['low', 'normal', 'high', 'urgent'].includes(priority)) {
    return t(`mail.priority.${priority}`);
  }
  return priority;
}

/** 折叠连续空白字符用于单行/紧凑摘要展示 */
function compactText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/**
 * 按业务优先级解析通知关联资源的目标站内路由：
 * 私信会话 -> 群组邀请（校验 metadata.invite_id 与 resourceId 一致性）-> 群组帖/评 ->
 * 普通帖子/评论 -> 目标用户主页 -> 登录告警安全会话页。
 */
function resourceHref(
  notification: NotificationVM,
  metadata: NotificationMetadata
): string | null {
  if (notification.type === 'direct_message' || notification.resourceType === 'direct_message') {
    const conversationId = notificationTargetId(metadata.conversation_id);
    return conversationId === null ? null : localePath({
      path: '/chat',
      query: { conversation: String(conversationId) }
    });
  }
  if (notification.type === 'group_invite' || notification.resourceType === 'group_invite') {
    const cited = notificationTargetId(metadata.invite_id);
    const resource = notification.resourceType === 'group_invite' ? notificationTargetId(notification.resourceId) : null;
    // 若 metadata 与 resourceId 同时存在且数值冲突，放弃精确聚焦以防指向错误邀请
    const invite = cited !== null && resource !== null && cited !== resource ? null : cited ?? resource;
    return localePath({ path: '/groups/invites', query: invite === null ? {} : { invite: String(invite) } });
  }
  if (isGroupPostNotice(notification)) {
    const query = groupNotificationQuery(notification, metadata);
    return query ? localePath({ path: '/groups/posts', query }) : null;
  }
  const { postId, commentId } = postNotificationTarget(notification, metadata);
  if (postId) {
    return localePath({
      path: `/tweet/${postId}`,
      query: commentId === null ? {} : { comment: String(commentId) }
    });
  }

  if (
    notification.resourceType === 'user' &&
    notification.resourceId
  ) {
    return localePath(
      `/user/${notification.resourceId}/profile`
    );
  }

  const targetUserId = metadataNumber(metadata, 'target_user_id');
  if (targetUserId) {
    return localePath(`/user/${targetUserId}/profile`);
  }

  if (notification.type === 'login_alert') {
    return localePath('/account/active');
  }

  return null;
}

/** 根据通知类型与资源类型返回主操作按钮文案（查看会话/主页/安全会话/评论/邀请/帖子） */
function primaryActionLabel(notification: NotificationVM): string {
  if (notification.type === 'direct_message' || notification.resourceType === 'direct_message') {
    return t('mail.actions.viewConversation');
  }
  if (notification.type === 'follow') {
    return t('mail.actions.viewProfile');
  }
  if (notification.type === 'login_alert') {
    return t('mail.actions.viewSession');
  }
  if (notification.resourceType === 'comment' || isGroupCommentNotice(notification)) {
    return t('mail.actions.viewComment');
  }
  if (notification.type === 'group_invite' || notification.resourceType === 'group_invite') {
    return t('mail.actions.viewInvite');
  }
  return t('mail.actions.viewTweet');
}

/** 构造预览卡片数据；文本经压缩为空时返回 null 避免渲染空卡片 */
function buildPreview(
  title: string,
  text: string,
  to: string | null
): MailPreview | null {
  const compact = compactText(text);
  if (!compact) return null;
  return {
    title,
    text: compact,
    to
  };
}

/**
 * 编排通知详情页的主/副两级上下文摘录预览：
 * 优先展示互动摘录（评论/回复/引用/转发）作为主预览，原帖或父评论顺位填充副预览。
 */
function previewsForNotification(
  notification: NotificationVM,
  metadata: NotificationMetadata,
  href: string | null
): {
  primaryPreview: MailPreview | null;
  secondaryPreview: MailPreview | null;
} {
  const actionText =
    metadataString(metadata, 'comment_excerpt') ||
    metadataString(metadata, 'reply_excerpt') ||
    metadataString(metadata, 'quote_excerpt') ||
    metadataString(metadata, 'retweet_excerpt');
  const postText = metadataString(metadata, 'post_excerpt');
  const parentCommentText = metadataString(
    metadata,
    'parent_comment_excerpt'
  );

  const actionPreview = buildPreview(
    notification.resourceType === 'comment' || isGroupCommentNotice(notification)
      ? t('mail.preview.comment')
      : t('mail.preview.action'),
    actionText,
    href
  );
  const postPreview = buildPreview(
    t('mail.preview.post'),
    postText,
    href
  );
  const parentPreview = buildPreview(
    t('mail.preview.parentComment'),
    parentCommentText,
    href
  );

  return {
    primaryPreview: actionPreview ?? postPreview,
    secondaryPreview: actionPreview
      ? postPreview ?? parentPreview
      : parentPreview
  };
}

/** 提取通知右侧详情面板的结构化元信息键值对（帖子/评论 ID、设备、IP、解析后的 UA 与资源标识） */
function detailsForNotification(
  notification: NotificationVM,
  metadata: NotificationMetadata
): MailDetailItem[] {
  const details: MailDetailItem[] = [];
  const { postId, commentId } = postNotificationTarget(notification, metadata);
  const deviceInfo = metadataString(metadata, 'device_info');
  const ipAddress = metadataString(metadata, 'ip_address');
  const userAgent = metadataString(metadata, 'user_agent');

  if (postId) {
    details.push({
      label: t('mail.details.postId'),
      value: String(postId)
    });
  }
  if (commentId) {
    details.push({
      label: t('mail.details.commentId'),
      value: String(commentId)
    });
  }
  if (deviceInfo) {
    details.push({
      label: t('mail.details.device'),
      value: deviceInfo
    });
  }
  if (ipAddress) {
    details.push({
      label: t('mail.details.ipAddress'),
      value: ipAddress
    });
  }
  if (userAgent) {
    details.push({
      label: t('mail.details.userAgent'),
      value: parseUserAgent(userAgent)?.summary ?? userAgent
    });
  }
  if (notification.resourceType) {
    details.push({
      label: t('mail.details.resource'),
      value: `${notification.resourceType}${
        notification.resourceId
          ? ` #${notification.resourceId}`
          : ''
      }`
    });
  }

  return details;
}

/** 将后端 NotificationVM 转换为 Mail.vue 消费的 MailItem，并格式化安全类通知正文与 UA */
function mapNotificationToMail(
  notification: NotificationVM
): MailItem {
  const metadata = metadataRecord(notification);
  const href = resourceHref(notification, metadata);
  const actorHref = notification.actor
    ? localePath(`/user/${notification.actor.id}/profile`)
    : null;
  const label = typeLabel(notification.type);
  const previews = previewsForNotification(
    notification,
    metadata,
    href
  );

  return {
    id: String(notification.id),
    avatar: notification.actor?.avatarUrl || '',
    name:
      notification.actor?.name ||
      notification.actor?.username ||
      t('notifications.mail.systemName'),
    email:
      notification.actor?.username ||
      t('notifications.mail.systemEmail'),
    subject: notification.title || label,
    text: formatSecurityMessage(notification.message).text,
    date: notification.createdAt,
    read: notification.read,
    labels: [label],
    type: notification.type,
    typeLabel: label,
    priority: notification.priority,
    priorityLabel: priorityLabel(notification.priority),
    href,
    actorHref,
    primaryActionLabel: primaryActionLabel(notification),
    details: detailsForNotification(notification, metadata),
    primaryPreview: previews.primaryPreview,
    secondaryPreview: previews.secondaryPreview,
    rawUserAgent: formatSecurityMessage(notification.message).rawUserAgent ?? metadataString(metadata, 'user_agent'),
    actorId: notification.actor?.id ?? null
  };
}

// 响应式映射后的收件箱邮件列表
const mails = computed(() =>
  mailbox.notifications.value.map(mapNotificationToMail)
);

const hasNoNotifications = computed(
  () => mailbox.notifications.value.length === 0
);
</script>

<template>
  <div class="flex min-h-[calc(100dvh-4rem)] flex-col">
    <!-- 邮件式通知中心主视图：承载侧栏筛选、列表无限加载与详情操作 -->
    <Mail
      :mails="mails"
      :nav-collapsed-size="4"
      :load-more="mailbox.loadNextPage"
      :is-trash-view="showDeleted"
      :loading="mailbox.loading.value"
      :marking-listed="markingListed"
      @read-mail="handleReadMail"
      @delete-mail="handleDeleteMail"
      @restore-mail="handleRestoreMail"
      @set-read-status="handleSetMailReadStatus"
      @mark-all-read="handleMarkAllRead"
      @mark-listed-read="handleMarkListedRead"
      @refresh="handleRefresh"
      @filter-change="handleFilterChange"
    />

    <!-- 首屏无数据且请求异常时的底部错误提示 -->
    <div
      v-if="mailbox.error.value && hasNoNotifications"
      class="px-6 py-4 text-sm text-destructive"
    >
      {{ mailbox.error.value }}
    </div>
  </div>
</template>
