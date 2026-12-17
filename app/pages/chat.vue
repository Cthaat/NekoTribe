<!--
  实时聊天主工作台页面（使用 chat 布局）。
  核心职责：
  1. 统一承载「私信会话列表 / 群组频道列表」左侧导航与「独立私信视图 / 群组频道 ChatRoom」右侧主视口，并适配移动端单栏切换；
  2. 管理 WebSocket 实时事件分发、房间订阅/断线重连恢复、在线状态、正在输入提示（Typing）、频道与私信已读回执防抖上报；
  3. 协调附件上传（支持 B13 进度与取消、按 File+authRevision 去重）、WebRTC 音视频通话、URL 深链（?dm/?conversation）、命令面板检索，
     以及 B22 全局消息搜索/通话记录/消息串与 B23 AI 频道摘要弹窗。
-->
<script setup lang="ts">
import { useMessageArrivals } from '@/composables/useMessageArrivals';
import {
  computed,
  onBeforeUnmount,
  onMounted,
  ref,
  shallowReactive,
  watch
} from 'vue';
import { toast } from 'vue-sonner';
import {
  Bell,
  BellOff,
  Copy,
  ArrowLeft,
  AlertTriangle,
  Hash,
  History,
  Inbox,
  Link,
  Loader2,
  Phone,
  Search,
  UserPlus,
  Video
} from 'lucide-vue-next';
import ChatChannelList from '@/components/ChatChannelList.vue';
import ChatDirectConversationList from '@/components/ChatDirectConversationList.vue';
import UserAvatar from '@/components/UserAvatar.vue';
import { notificationTargetId } from '@/utils/post-notification-target';
import ChatRoom from '@/components/ChatRoom.vue';
import ChatInput from '@/components/ChatInput.vue';
import ChatMessage from '@/components/ChatMessage.vue';
import ChatSearchFilters from '@/components/ChatSearchFilters.vue';
import { useCommandChatSearch } from '@/composables/useCommandChatSearch';
import { authQueueFor } from '@/services/auth-request-queue';
import GroupManageModal from '@/components/GroupManageModal.vue';
import ChatGlobalSearchDialog from '@/components/b22/ChatGlobalSearchDialog.vue';
import ChatThreadDialog from '@/components/b22/ChatThreadDialog.vue';
import CallHistoryDialog from '@/components/b22/CallHistoryDialog.vue';
import {
  isB22ChatDiscoveryEnabled,
  type B22ChatGlobalSearchHit
} from '@/utils/b22-chat-discovery';
import AiChannelDigestDialog from '@/components/b23/AiChannelDigestDialog.vue';
import { isB23AiReadingEnabled } from '@/utils/b23-ai-reading';
import {
  Avatar,
  AvatarFallback,
  AvatarImage
} from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import type {
  Channel,
  ChannelCategory
} from '@/components/ChatChannelList.vue';
import type { ChatMessageType } from '@/components/ChatMessage.vue';
import type { ChatMember } from '@/components/ChatMemberList.vue';
import {
  isDirectMessageForConversation,
  v2CreateChatChannel,
  v2CreateChatMessage,
  v2CreateDirectConversation,
  v2CreateDirectMessage,
  v2CreateChatReaction,
  v2CreateGroupInvite,
  v2DeleteChatChannel,
  v2DeleteChatMessage,
  v2DeleteDirectMessage,
  v2DeleteChatReaction,
  v2ListChatChannels,
  v2ListChatGroups,
  v2ListChatMembers,
  v2ListChatMessages,
  v2ListDirectConversations,
  v2ListDirectMessages,
  v2GetDirectReadStatus,
  v2ReadDirectMessage,
  v2SetDirectReadStatus,
  v2SetDirectMessageReaction,
  v2SetChatChannelMuteStatus,
  v2SetChatReadStatus,
  v2SetChatMessagePinStatus,
  v2UpdateChatChannel,
  v2UpdateChatMessage,
  v2UploadMedia
} from '@/api/v2';
import type { ChatMessageFilters } from '@/api/v2/chat';
import type { CallMode } from '@/api/v2/webrtc';
import { getGroup } from '@/services/groups';
import {
  buildChatChannelCategories,
  mapV2DirectConversationMember,
  mapV2DirectMessage,
  mapV2ChatGroup,
  mapV2ChatMember,
  mapV2ChatMessage,
  mergeDirectMessages,
  reconcileDirectHistory,
  replaceChatMessage
} from '@/services/chat';
import type { ChatGroupVM } from '@/services/chat';
import { v2SearchUsers } from '@/services/users';
import { groupInviteeId, normalizeGroupInviteCode } from '@/utils/group-invite';
import { usePreferenceStore } from '@/stores/user';
import { useRealtimeSocket } from '@/composables/useRealtimeSocket';
import { useChatTyping } from '@/composables/useChatTyping';
import { useDirectMessageViewport } from '@/composables/useDirectMessageViewport';
import { useWebRtcCalls } from '@/composables/useWebRtcCalls';
import { useB13MediaUpload } from '@/composables/useB13MediaUpload';
import B13UploadProgressCard from '@/components/b13/B13UploadProgressCard.vue';
import type { RealtimeMessage } from '@/composables/useRealtimeSocket';
import type { Group } from '@/types/groups';
import type {
  V2CreateGroupInviteData,
  V2ChatMessage,
  V2DirectConversation,
  V2DirectMessage,
  V2DirectReadStatus
} from '@/types/v2';
import type { PublicUserVM } from '@/types/users';
import { confirmedChatUnread, displayedChatCursor } from '@/utils/chat-channel-read';
import { isPrivateMediaContent } from '@/utils/private-media';

const { t } = useAppLocale();
const localePath = useLocalePath();
const route = useRoute();
const router = useRouter();
const LAST_CHAT_GROUP_STORAGE_PREFIX =
  'nekotribe.chat.lastGroupId';

definePageMeta({
  layout: 'chat'
});

// 聊天 WebSocket 事件通用载荷结构，覆盖频道消息、私信、在线状态与房间就绪通知
interface ChatWsEvent {
  type: string;
  data?: {
    code?: string;
    room?: string;
    channel_id?: number;
    conversation_id?: number;
    message_id?: number;
    user_id?: number;
    online_status?: 'online' | 'offline' | 'hidden';
    last_seen_at?: string | null;
    message?: V2ChatMessage;
    viewer_neutral?: boolean;
    direct_message?: V2DirectMessage;
  };
}

const preferenceStore = usePreferenceStore();
const b13Upload = useB13MediaUpload();

// 终止当前正在进行的频道或私信附件上传，并重置 B13 上传进度卡片
function abortActiveChatUpload(): void {
  channelAttachmentUpload?.abort();
  directAttachmentUpload?.abort();
  b13Upload.resetProgress();
}
// 实时通道、WebRTC 通话、全局命令面板聊天检索与认证队列实例
const realtime = useRealtimeSocket();
const calls = useWebRtcCalls();
const app = useNuxtApp();
const commandSearch = useCommandChatSearch();
const commandAuth = authQueueFor(app);

// 群组列表、分页状态与当前选中群组的频道目录状态
const groups = ref<ChatGroupVM[]>([]);
const groupPage = ref(1);
const hasMoreGroups = ref(false);
const loadingMoreGroups = ref(false);
const activeGroup = ref<ChatGroupVM | null>(null);
const loadingGroupChannels = ref(false);
const channelLoadFailed = ref(false);
const channelCategories = ref<ChannelCategory[]>([]);
// 频道静音请求并发锁与已确认版本号，避免旧的频道列表刷新覆盖更新的静音切换结果
const muteRequests = shallowReactive(new Map<number, AbortController>());
const confirmedMutes = new Map<number, { muted: boolean; revision: number }>();
let muteRevision = 0;
let channelsRequest = 0;
const isMutePending = (channelId: number) => muteRequests.has(channelId);

// 当前激活频道、成员列表、消息流、发送与附件上传缓存状态
const activeChannel = ref<Channel | null>(null);
const members = ref<ChatMember[]>([]);
const messages = ref<ChatMessageType[]>([]);
const isLoading = ref(true);
const isLoadingMessages = ref(false);
const failedMessageLoad = ref<boolean | null>(null);
const isSending = ref(false);
// 输入区上下文版本号：切换频道/会话/登录态时递增，用于使过期发送与交互回调失效
const channelComposerRevision = ref(0);
// 以 File 对象为键缓存已上传的媒体 ID 及对应 authRevision，发送失败重试时免重复上传
let uploadedChannelAttachments = new WeakMap<File, { id: number; authRevision: number }>();
let channelAttachmentUpload: AbortController | null = null;
const channelWriteBusy = ref(false);
let channelWriteRevision = 0;
const errorMessage = ref('');
const messagePage = ref(1);
const hasMoreMessages = ref(false);
const channelSearch = ref<ChatMessageFilters | null>(null);
// 频道已读游标防抖定时器与串行同步状态
let channelReadTimer: ReturnType<typeof setTimeout> | undefined;
let pendingChannelRead = 0;
let channelReadReceipt = 0;
let syncingChannelRead = false;

// 频道新建/编辑弹窗、群组邀请弹窗、通知与群组设置弹窗状态
const createChannelDialogOpen = ref(false);
const editingChannelId = ref<number | null>(null);
const createChannelName = ref('');
const channelCategory = ref('');
const channelPrivate = ref(false);
const inviteDialogOpen = ref(false);
const inviteSearchQuery = ref('');
const inviteMessage = ref('');
const inviteMaxUses = ref(25);
const inviteExpireHours = ref(168);
const inviteUsers = ref<PublicUserVM[]>([]);
const selectedInvitee = ref<PublicUserVM | null>(null);
const createdInvite = ref<V2CreateGroupInviteData | null>(null);
const isSearchingInviteUsers = ref(false);
const isCreatingInvite = ref(false);
const inviteResultUnknown = ref(false);
const pendingInvitee = computed(() => groupInviteeId(inviteSearchQuery.value, selectedInvitee.value?.id));
const notificationSettingsOpen = ref(false);
const groupSettingsOpen = ref(false);
const groupSettingsModel = ref<Group | null>(null);
// 私信会话列表、独立私信视图与抽屉视图共享状态、分页与已读回执控制
const directConversationId = ref<number | null>(null);
const directMessageTargetId = ref<number | null>(null);
const directMessageStandaloneTarget = ref<ChatMember | null>(null);
const directSearch = ref<ChatMessageFilters | null>(null);
const standaloneDirectSearchOpen = ref(false);
const standaloneDirectReplyId = ref<number | null>(null);
// 将当前待回复的私信 ID 映射为 ChatInput 所需的展示模型
const standaloneDirectReply = computed(() => {
  const message = directMessages.value.find(item => item.message_id === standaloneDirectReplyId.value);
  return message ? mapV2DirectMessage(message) : null;
});
let directAttachmentUpload: AbortController | null = null;
// 私信上下文切换版本号，用于取消旧会话的加载/发送/已读与表情请求
let directSelectionRevision = 0;
let directLinkRequest = 0;
const directLinkStatus = ref<'loading' | 'failed' | null>(null);
const directConversations = ref<V2DirectConversation[]>([]);
const directListPage = ref(1);
const hasMoreDirectConversations = ref(false);
let requestedDirectListPage = 1;
const directMessages = ref<V2DirectMessage[]>([]);
const directHistoryPage = ref(1);
const hasOlderDirectMessages = ref(false);
const loadingOlderDirectMessages = ref(false);
const isLoadingDirectConversations = ref(false);
const isLoadingDirectMessages = ref(false);
let directReadTimer: ReturnType<typeof setTimeout> | undefined;
let pendingDirectRead = 0;
let activeDirectReadWrite: number | null = null;
let directReadRequest = 0;
const directReadStatus = ref<V2DirectReadStatus | null>(null);
const standaloneDirectList = ref<HTMLElement | null>(null);
const directSheetOpen = ref(false);
const isSendingDirectMessage = ref(false);
// 移动端视口控制：true 显示左侧会话/频道列表，false 显示右侧聊天内容区
const isMobileNavigationOpen = ref(true);

const currentUserId = computed(
  () => preferenceStore.preferences.user.id
);
// 分别维护频道与私信维度的「正在输入」状态上报与接收
const channelTyping = useChatTyping('channel_id', () => activeChannel.value?.id, () => currentUserId.value, realtime.send);
const directTyping = useChatTyping('conversation_id', () => directConversationId.value, () => currentUserId.value, realtime.send);
// 计算对方已读游标所覆盖的最后一条由当前用户发送的私信 ID，用于在该消息下方渲染「已读」标记
const lastSeenOwnDirectMessage = computed(() => {
  const through = directReadStatus.value?.participant_last_read_message_id ?? 0;
  return directMessages.value.reduce((latest, message) => message.author.user_id === currentUserId.value &&
    message.message_id <= through ? Math.max(latest, message.message_id) : latest, 0);
});
// 监听独立私信消息列表视口可见性，当对方发来的消息进入可视区时自动上报已读游标
useDirectMessageViewport(standaloneDirectList, () => directMessages.value.map(item => item.message_id).join(','),
  () => directMessageStandaloneTarget.value !== null && directSearch.value === null, markVisibleDirectMessage);
const currentUserName = computed(
  () =>
    preferenceStore.preferences.user.name ||
    preferenceStore.preferences.user.username ||
    t('chat.currentUser.name')
);
const canManage = computed(
  () => activeGroup.value?.canManage ?? false
);
// 频道发言权限：普通文本频道所有成员可发，公告频道仅群组管理员可发
const canSendActiveChannel = computed(() => {
  const channel = activeChannel.value;
  if (!channel) return false;
  if (channel.type === 'text') return true;
  if (channel.type === 'announcement') return canManage.value;
  return false;
});
const isDirectMessageStandalone = computed(
  () => directMessageStandaloneTarget.value !== null
);
const chatChannels = computed(() => allChannels());
const existingMemberIds = computed(
  () => new Set(members.value.map(member => member.id))
);
// 过滤邀请候选人：排除当前用户自身以及已在群组内的成员
const inviteCandidates = computed(() =>
  inviteUsers.value.filter(
    user =>
      user.id !== currentUserId.value &&
      !existingMemberIds.value.has(user.id)
  )
);
const pinnedMessages = computed(() =>
  messages.value.filter(message => message.isPinned)
);
const membersById = computed(
  () => new Map(members.value.map(member => [member.id, member]))
);
// 按 UTF-8 字节长度校验频道名称（<=100 字节）与分类名（<=50 字节），与后端字段约束保持一致
const channelEncoder = new TextEncoder();
const channelNameBytes = computed(() => channelEncoder.encode(createChannelName.value.trim()).length);
const channelCategoryBytes = computed(() => channelEncoder.encode(channelCategory.value.trim()).length);
const canSubmitCreateChannel = computed(
  () =>
    channelNameBytes.value > 0 && channelNameBytes.value <= 100 &&
    channelCategoryBytes.value <= 50 && !channelWriteBusy.value
);

function showMobileNavigation(): void {
  isMobileNavigationOpen.value = true;
}

function showMobileContent(): void {
  isMobileNavigationOpen.value = false;
}

// 模块级生命周期句柄与各类异步请求递增序号（用于丢弃晚到的过期请求）
let unsubscribeRealtime: (() => void) | undefined;
let joinedChannel: number | null = null;
let disposed = false;
let messageRequest = 0;
let groupRequest = 0;
let conversationRequest = 0;
let conversationListRequest = 0;
let chatRequest = 0;
let inviteSearchTimer: ReturnType<typeof setTimeout> | null =
  null;
let inviteSearchRequest: AbortController | undefined;
let inviteSubmitRequest: AbortController | undefined;

// 展平所有分类下的频道列表，便于按 ID 查找与批量遍历
function allChannels(): Channel[] {
  return channelCategories.value.flatMap(
    category => category.channels
  );
}

// 按用户 ID 隔离本地存储键，记忆各账号最近访问的群组
function lastChatGroupStorageKey(): string {
  const userId = currentUserId.value;
  return `${LAST_CHAT_GROUP_STORAGE_PREFIX}:${
    Number.isFinite(userId) && userId > 0
      ? String(userId)
      : 'guest'
  }`;
}

function readLastChatGroupId(): number | null {
  if (!import.meta.client) return null;
  try {
    const raw = window.localStorage.getItem(
      lastChatGroupStorageKey()
    );
    const id = Number(raw);
    return Number.isInteger(id) && id > 0 ? id : null;
  } catch {
    return null;
  }
}

function writeLastChatGroupId(groupId: number): void {
  if (!import.meta.client) return;
  try {
    window.localStorage.setItem(
      lastChatGroupStorageKey(),
      String(groupId)
    );
  } catch {
    // Storage can be unavailable in private browsing or SSR-like previews.
  }
}

function forgetLastChatGroupId(groupId: number): void {
  if (readLastChatGroupId() !== groupId || !import.meta.client) {
    return;
  }
  try {
    window.localStorage.removeItem(lastChatGroupStorageKey());
  } catch {
    // Ignore storage failures; the chat can still fall back to the first group.
  }
}

// 计算进入聊天页时默认打开的群组：优先恢复上次访问的群组，否则回退到群组列表首项
function preferredChatGroup(): ChatGroupVM | null {
  const lastGroupId = readLastChatGroupId();
  return (
    (lastGroupId
      ? groups.value.find(group => group.id === lastGroupId)
      : null) ??
    groups.value[0] ??
    null
  );
}

function findCategoryName(categoryId: number): string {
  return (
    channelCategories.value.find(
      category => category.id === categoryId
    )?.name ?? t('chat.defaultCategoryName')
  );
}

function absoluteUrl(pathOrUrl: string): string {
  if (
    /^https?:\/\//i.test(pathOrUrl) ||
    typeof window === 'undefined'
  ) {
    return pathOrUrl;
  }
  return new URL(pathOrUrl, window.location.origin).toString();
}

function inviteUrl(
  invite: V2CreateGroupInviteData | null
): string | null {
  const code = normalizeGroupInviteCode(invite?.invite_code);
  return code ? absoluteUrl(`/groups/invite/${code}`) : null;
}

async function copyText(value: string): Promise<void> {
  if (typeof navigator === 'undefined' || !navigator.clipboard) {
    return;
  }
  await navigator.clipboard.writeText(value);
}

async function copyCreatedInvite(): Promise<void> {
  const url = inviteUrl(createdInvite.value);
  if (!url) return;
  await copyText(url);
  toast.success(t('chat.feedback.inviteCopied'));
}

function openInviteDialog(): void {
  if (!activeGroup.value || inviteDialogOpen.value) return;
  inviteSearchQuery.value = '';
  inviteMessage.value = '';
  inviteDialogOpen.value = true;
}

function openNotificationSettings(): void {
  notificationSettingsOpen.value = true;
}

// 打开群组设置弹窗并拉取最新完整群组配置；拉取失败时关闭弹窗避免展示陈旧数据
async function openGroupSettings(): Promise<void> {
  if (!activeGroup.value) return;
  groupSettingsOpen.value = true;
  try {
    groupSettingsModel.value = await getGroup(activeGroup.value.id);
  } catch (error) {
    toast.error(t('chat.feedback.loadSettingsFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
    groupSettingsOpen.value = false;
  }
}

// 群组资料更新后同步刷新左侧群组列表与当前激活群组摘要
function handleGroupSettingsUpdated(group: Group): void {
  groupSettingsModel.value = group;
  const target = groups.value.find(item => item.id === group.id);
  if (target) {
    target.name = group.name;
    target.avatar = group.avatar;
  }
  if (activeGroup.value?.id === group.id) {
    activeGroup.value = {
      ...activeGroup.value,
      name: group.name,
      avatar: group.avatar
    };
  }
}

// 群组被解散或删除后从列表移除并清除本地记忆；若删除的是当前群组则重置频道/消息并自动切至下一个可用群组
function handleGroupDeleted(groupId: number): void {
  groups.value = groups.value.filter(group => group.id !== groupId);
  forgetLastChatGroupId(groupId);
  groupSettingsOpen.value = false;
  groupSettingsModel.value = null;
  if (activeGroup.value?.id !== groupId) return;
  activeGroup.value = null;
  activeChannel.value = null;
  loadingGroupChannels.value = false;
  channelLoadFailed.value = false;
  channelCategories.value = [];
  messages.value = [];
  members.value = [];
  const next = groups.value[0];
  if (next) {
    void loadGroup(next);
  }
}

/**
 * 同步当前激活频道的 WebSocket 房间订阅状态。
 * - 连接未就绪时仅重置本地 joinedChannel 标记；
 * - 切换频道时先发送 chat_leave_channel 退订旧房间，再发送 chat_join_channel 订阅新房间。
 */
function syncChatChannel(ready: boolean, channelId: number | null): void {
  if (!ready) {
    joinedChannel = null;
    return;
  }
  if (joinedChannel === channelId) return;
  if (joinedChannel !== null) {
    realtime.send({type: 'chat_leave_channel', data: {channelId: joinedChannel}});
    joinedChannel = null;
  }
  if (channelId !== null &&
      realtime.send({type: 'chat_join_channel', data: {channelId}})) {
    joinedChannel = channelId;
  }
}

// 在 HTTP 历史消息拉取期间缓存实时到达的频道消息增量/删除墓碑（null），拉取完成后统一重放以防状态回滚
let liveChannelChanges: Map<number, ChatMessageType | null> | null = null;
const pendingChannelReactions = new Set<number>();

// 插入或覆盖频道消息；若该消息在本次拉取窗口内已被标记删除（墓碑 null），忽略晚到的更新事件
function upsertMessage(message: ChatMessageType): void {
  if (liveChannelChanges?.get(message.id) === null) return;
  liveChannelChanges?.set(message.id, message);
  messages.value = replaceChatMessage(messages.value, message);
}

// 从频道消息流中移除已删除消息并记录删除墓碑
function removeChannelMessage(messageId: number): void {
  liveChannelChanges?.set(messageId, null);
  messages.value = messages.value.filter(message => message.id !== messageId);
}

// 在 HTTP 私信历史拉取期间缓存实时变更/删除墓碑，以及私信表情并发锁、单条刷新控制器与删除确认态
let liveDirectChanges: Map<number, V2DirectMessage | null> | null = null;
// 值表示在本次表情提交期间是否收到了远端更新事件，若为 true 则在 finally 中补拉一次最新消息
const pendingDirectReactions = new Map<number, boolean>();
const directMessageRefreshes = new Map<number, AbortController>();
const directDeleteTarget = ref<V2DirectMessage | null>(null);
const deletingDirect = ref(false);

// 仅允许删除当前打开会话中、由自己发送且服务端标记可删且未删除的私信
function canDeleteDirectMessage(message: V2DirectMessage): boolean {
  return message.conversation_id === directConversationId.value &&
    message.author.user_id === currentUserId.value && message.can_delete && !message.is_deleted;
}

function requestDirectDelete(message: V2DirectMessage): void {
  if (!deletingDirect.value && canDeleteDirectMessage(message)) directDeleteTarget.value = message;
}

function closeDirectDelete(): void {
  directDeleteTarget.value = null;
  deletingDirect.value = false;
}

// 执行私信删除：成功后移除本地消息、抹除会话列表中的被删预览并后台刷新会话列表以回填上一条预览
async function confirmDirectDelete(): Promise<void> {
  const message = directDeleteTarget.value;
  if (!message || deletingDirect.value || !canDeleteDirectMessage(message)) return;
  const ownsPage = captureChatOwner();
  const current = () => ownsPage() && directDeleteTarget.value === message &&
    directConversationId.value === message.conversation_id;
  deletingDirect.value = true;
  try {
    await v2DeleteDirectMessage(message.conversation_id, message.message_id);
    if (!current()) return;
    removeDirectMessage(message.message_id);
    hideDeletedDirectPreview(message.conversation_id, message.message_id);
    closeDirectDelete();
    void loadDirectConversations(false);
  } catch {
    if (current()) toast.error(t('chat.feedback.deleteFailed'));
  } finally {
    if (current()) deletingDirect.value = false;
  }
}

// 插入或合并单条私信，遵循删除墓碑避免已删消息复活
function upsertDirectMessage(message: V2DirectMessage): void {
  if (liveDirectChanges?.get(message.message_id) === null) return;
  liveDirectChanges?.set(message.message_id, message);
  directMessages.value = mergeDirectMessages(directMessages.value, [message]);
}

// 移除被删私信并清理其关联的刷新请求、回复目标及所有引用该消息的 reply_to 字段
function removeDirectMessage(messageId: number): void {
  liveDirectChanges?.set(messageId, null);
  directMessageRefreshes.get(messageId)?.abort();
  directMessageRefreshes.delete(messageId);
  if (standaloneDirectReplyId.value === messageId) standaloneDirectReplyId.value = null;
  directMessages.value = directMessages.value.flatMap(message => {
    if (message.message_id === messageId) return [];
    if (message.reply_to?.message_id !== messageId) return [message];
    const updated = { ...message, reply_to: undefined };
    liveDirectChanges?.set(message.message_id, updated);
    return [updated];
  });
}

/**
 * 收到 direct_message_updated 推送后按 ID 刷新单条私信（如表情回应变更）。
 * 若当前消息正在执行本地表情写操作，仅置位延迟刷新标记待写操作结束后补拉，防止读写乱序覆盖。
 */
async function refreshDirectMessage(conversationId: number, messageId: number): Promise<void> {
  const owner = captureChatOwner();
  const selection = directSelectionRevision;
  const current = () => owner() && selection === directSelectionRevision &&
    directConversationId.value === conversationId &&
    directMessages.value.some(message => message.message_id === messageId);
  if (!current()) return;
  if (pendingDirectReactions.has(messageId)) {
    pendingDirectReactions.set(messageId, true);
    return;
  }
  directMessageRefreshes.get(messageId)?.abort();
  const request = new AbortController();
  directMessageRefreshes.set(messageId, request);
  try {
    const updated = await v2ReadDirectMessage(conversationId, messageId, request.signal);
    if (current() && directMessageRefreshes.get(messageId) === request) upsertDirectMessage(updated);
  } catch {
    // A deleted or no-longer-visible message may disappear during the refresh.
  } finally {
    if (directMessageRefreshes.get(messageId) === request) directMessageRefreshes.delete(messageId);
  }
}

// 切换当前用户对私信的表情回应：串行锁防止重复提交，结束后若存在积压刷新标记则补拉最新状态
async function handleDirectReaction(messageId: number, emoji: string): Promise<void> {
  const message = directMessages.value.find(item => item.message_id === messageId);
  if (!message || pendingDirectReactions.has(messageId)) return;
  const owner = captureChatOwner();
  const selection = directSelectionRevision;
  const current = () => owner() && selection === directSelectionRevision &&
    directConversationId.value === message.conversation_id;
  if (!current()) return;
  directMessageRefreshes.get(messageId)?.abort();
  directMessageRefreshes.delete(messageId);
  pendingDirectReactions.set(messageId, false);
  try {
    const reacted = message.reactions?.some(item => item.emoji === emoji && item.reacted_by_me) ?? false;
    const updated = await v2SetDirectMessageReaction(message.conversation_id, messageId, emoji, !reacted);
    if (current() && directMessages.value.some(item => item.message_id === messageId)) upsertDirectMessage(updated);
  } catch {
    if (current()) toast.error(t('chat.feedback.reactionFailed'));
  } finally {
    if (current()) {
      const refresh = pendingDirectReactions.get(messageId);
      pendingDirectReactions.delete(messageId);
      if (refresh) void refreshDirectMessage(message.conversation_id, messageId);
    }
  }
}

// 当会话最新一条消息被删除时，立即置空侧栏预览避免残留已删文案
function hideDeletedDirectPreview(conversationId: number, messageId: number): void {
  directConversations.value = directConversations.value.map(conversation =>
    conversation.conversation_id === conversationId && conversation.last_message?.message_id === messageId
      ? {...conversation, last_message: null}
      : conversation
  );
}

// 按最后一条消息时间（回退 updated_at）降序排列私信会话列表
function sortDirectConversations(
  items: V2DirectConversation[]
): V2DirectConversation[] {
  return [...items].sort((a, b) => {
    const left = new Date(
      a.last_message?.created_at || a.updated_at
    ).getTime();
    const right = new Date(
      b.last_message?.created_at || b.updated_at
    ).getTime();
    return right - left;
  });
}

// 将新/更新的私信会话并入列表并重排；列表不在第 1 页时不插入新会话，第 1 页截断至 20 条以维持分页语义
function upsertDirectConversation(
  conversation: V2DirectConversation
): void {
  const index = directConversations.value.findIndex(
    item => item.conversation_id === conversation.conversation_id
  );
  if (index === -1) {
    if (directListPage.value !== 1) return;
    const next = sortDirectConversations([
      conversation,
      ...directConversations.value
    ]);
    if (next.length > 20) hasMoreDirectConversations.value = true;
    directConversations.value = next.slice(0, 20);
    return;
  }

  const updated = [...directConversations.value];
  updated[index] = conversation;
  directConversations.value = sortDirectConversations(updated);
}

/**
 * 用新到达的私信增量更新侧栏会话预览与未读计数：
 * - 若会话尚未出现在当前页，直接触发静默列表刷新；
 * - 通过时间戳与 message_id 单调性校验，阻止历史/乱序消息覆盖更新的预览；
 * - 若当前处于第 2 页及以上，更新后后台刷新当前页以保持服务端分页排序一致。
 */
function updateDirectConversationPreview(
  message: V2DirectMessage,
  isActiveConversation: boolean
): void {
  const index = directConversations.value.findIndex(
    item => item.conversation_id === message.conversation_id
  );
  if (index === -1) {
    void loadDirectConversations(false);
    return;
  }

  const current = directConversations.value[index];
  if (!current) return;
  if (current.last_message) {
    if (message.message_id === current.last_message.message_id) return;
    const timeDifference = Date.parse(message.created_at) - Date.parse(current.last_message.created_at);
    if (timeDifference < 0 || (timeDifference === 0 && message.message_id < current.last_message.message_id)) return;
  }

  const updated = [...directConversations.value];
  const isIncoming = message.author.user_id !== currentUserId.value;
  updated[index] = {
    ...current,
    unread_count:
      isIncoming && !isActiveConversation
        ? current.unread_count + 1
        : isActiveConversation
          ? 0
          : current.unread_count,
    last_message: {
      message_id: message.message_id,
      content: message.content,
      author_name:
        message.author.display_name || message.author.username,
      created_at: message.created_at
    },
    updated_at: message.updated_at || message.created_at
  };
  directConversations.value = sortDirectConversations(updated);
  if (directListPage.value > 1) void loadDirectConversations(false);
}

// 更新频道列表中的最新消息摘要、时间及非激活频道的未读角标
function updateChannelPreview(
  rawMessage: V2ChatMessage,
  isActiveChannel: boolean
): void {
  for (const category of channelCategories.value) {
    const channel = category.channels.find(
      item => item.id === rawMessage.channel_id
    );
    if (!channel) continue;

    channel.lastMessage =
      rawMessage.content ||
      (rawMessage.media.length > 0
        ? t('chat.message.attachmentPreview')
        : '');
    channel.lastMessageTime = rawMessage.created_at;
    if (!isActiveChannel) {
      channel.unreadCount = (channel.unreadCount ?? 0) + 1;
    }
    break;
  }
}

// 将实时在线状态（online/offline/hidden）与最后活跃时间同步到成员列表及独立私信顶栏
function updateMemberPresence(
  userId: number,
  onlineStatus: 'online' | 'offline' | 'hidden',
  lastSeenAt?: string | null
): void {
  members.value = members.value.map(member =>
    member.id === userId
      ? {
          ...member,
          status:
            onlineStatus === 'online' ? 'online' : 'offline',
          lastSeenAt: lastSeenAt === undefined ? member.lastSeenAt : lastSeenAt
        }
      : member
  );
  if (directMessageStandaloneTarget.value?.id === userId) {
    directMessageStandaloneTarget.value = {
      ...directMessageStandaloneTarget.value,
      status: onlineStatus === 'online' ? 'online' : 'offline',
      lastSeenAt:
        lastSeenAt === undefined ? directMessageStandaloneTarget.value.lastSeenAt : lastSeenAt
    };
  }
}

/**
 * WebSocket 实时事件总分发入口，统一处理：
 * - typing_start / typing_stop：驱动频道与私信的正在输入提示；
 * - direct_read_updated：刷新当前会话或当前用户在其他设备产生的私信已读游标；
 * - system_notification (chat_channel_ready)：房间订阅就绪后重新拉取当前频道消息以补齐订阅间隙；
 * - presence_update：同步成员在线状态；
 * - chat_message / chat_message_updated / chat_reaction_updated：视图中立广播权限补全、消息增量合并与已读调度；
 * - direct_message / direct_message_updated / direct_message_deleted 与 chat_message_deleted：实时同步私信与频道删除状态。
 */
function handleWsMessage(event: RealtimeMessage): void {
  // 1. 正在输入状态广播
  if (event.type === 'typing_start' || event.type === 'typing_stop') {
    channelTyping.receive(event);
    directTyping.receive(event);
    return;
  }
  // 2. 私信已读游标更新（当前打开的会话，或本人于其他终端阅读某会话）
  if (event.type === 'direct_read_updated') {
    const conversationId = event.data?.conversation_id;
    const reader = event.data?.reader_id;
    if (typeof conversationId === 'number' && Number.isSafeInteger(conversationId) && conversationId > 0 &&
        (conversationId === directConversationId.value || reader === currentUserId.value)) {
      void refreshDirectReadStatus(conversationId);
    }
    return;
  }
  const payload: ChatWsEvent = event;
  const channelId = payload.data?.channel_id;
  // 3. 频道订阅确认通知：触发一次消息同步以补全建连或切频道期间可能漏掉的消息
  if (payload.type === 'system_notification' && payload.data?.code === 'chat_channel_ready') {
    if (channelId !== undefined && joinedChannel === channelId && activeChannel.value?.id === channelId &&
        payload.data.room === `chat:channel:${channelId}`) {
      void app.runWithContext(() => loadMessages(channelId));
    }
    return;
  }
  // 4. 用户在线状态变化
  if (
    payload.type === 'presence_update' &&
    payload.data?.user_id &&
    payload.data.online_status
  ) {
    updateMemberPresence(
      payload.data.user_id,
      payload.data.online_status,
      payload.data.last_seen_at
    );
    return;
  }

  const isActiveChannel =
    channelId !== undefined &&
    activeChannel.value?.id === channelId;

  // 5. 群组频道消息新增、编辑与表情回应更新
  if (
    [
      'chat_message',
      'chat_message_updated',
      'chat_reaction_updated'
    ].includes(payload.type) &&
    payload.data?.message
  ) {
    const vm = mapV2ChatMessage(
      payload.data.message,
      membersById.value
    );
    const existing = isActiveChannel ? messages.value.find(message => message.id === vm.id) : undefined;
    if (isActiveChannel && !channelSearch.value) {
      // 服务端广播的 viewer_neutral 载荷不含单用户权限与本人点赞态，需按本地角色与已有消息补全
      if (payload.data.viewer_neutral === true) {
        vm.canPin = canManage.value;
        vm.canDelete = canManage.value || vm.author.id === currentUserId.value;
        const reacted = new Set(existing?.reactions?.filter(reaction => reaction.reacted).map(reaction => reaction.emoji));
        for (const reaction of vm.reactions ?? []) reaction.reacted = reacted.has(reaction.emoji);
      }
      if (payload.type !== 'chat_reaction_updated') upsertMessage(vm);
      else if (existing) upsertMessage({ ...existing, reactions: vm.reactions });
    }
    // 新消息更新侧栏预览；若为当前可见频道的他人新消息，延迟上报频道已读游标
    if (payload.type === 'chat_message') {
      const own = vm.author.id === currentUserId.value;
      updateChannelPreview(payload.data.message, own || Boolean(existing));
      if (channelId && isActiveChannel && !own && !existing && !channelSearch.value) {
        pendingChannelRead = Math.max(pendingChannelRead, vm.id);
        scheduleChannelRead();
      }
    }
    return;
  }

  // 6. 私信内容或表情更新：拉取该条私信最新详情
  if (payload.type === 'direct_message_updated') {
    const { conversation_id: conversationId, message_id: messageId } = payload.data ?? {};
    if (typeof conversationId === 'number' && Number.isSafeInteger(conversationId) && conversationId > 0 &&
        typeof messageId === 'number' && Number.isSafeInteger(messageId) && messageId > 0) {
      void refreshDirectMessage(conversationId, messageId);
    }
    return;
  }

  // 7. 私信删除广播：从当前列表移除、关闭对应删除弹窗并刷新侧栏预览
  if (
    payload.type === 'direct_message_deleted' && Number.isSafeInteger(payload.data?.conversation_id) &&
    Number.isSafeInteger(payload.data?.message_id)
  ) {
    const conversationId = payload.data?.conversation_id ?? 0;
    const messageId = payload.data?.message_id ?? 0;
    if (conversationId <= 0 || messageId <= 0) return;
    if (directConversationId.value === conversationId) {
      removeDirectMessage(messageId);
      if (directDeleteTarget.value?.message_id === messageId) closeDirectDelete();
    }
    hideDeletedDirectPreview(conversationId, messageId);
    void loadDirectConversations(false);
    return;
  }

  // 8. 新私信到达：校验归属会话后合并至列表并更新侧栏会话预览
  if (payload.type === 'direct_message') {
    const directMessage = payload.data?.direct_message;
    if (!isDirectMessageForConversation(payload.data?.conversation_id, directMessage)) return;
    const isActiveConversation =
      directMessage.conversation_id === directConversationId.value;
    if (isActiveConversation && !directSearch.value) {
      upsertDirectMessage(directMessage);
    }
    updateDirectConversationPreview(
      directMessage,
      isActiveConversation && directMessage.author.user_id === currentUserId.value
    );
    return;
  }

  // 9. 群组频道消息删除广播：移除消息并刷新频道列表摘要
  if (
    payload.type === 'chat_message_deleted' &&
    payload.data?.message_id
  ) {
    if (isActiveChannel) {
      removeChannelMessage(payload.data.message_id);
    }
    if (channelId !== undefined && allChannels().some(channel => channel.id === channelId)) {
      void refreshChannels().catch(() => undefined);
    }
  }
}

// 捕获当前页面生命周期、WebSocket 归属代次与登录态修订号，返回校验闭包以阻断跨账号/卸载后的过期回调
function captureChatOwner(): () => boolean {
  const owner = realtime.ownerRevision.value;
  const authRevision = preferenceStore.authRevision();
  return () => !disposed && realtime.ownerRevision.value === owner &&
    preferenceStore.isAuthCurrent(authRevision);
}

// 判定指定频道当前是否真正处于用户可视区域（未切至私信/检索模式、页面前台可见、且移动端未停留在导航列表页）
function isVisibleChannel(channelId: number): boolean {
  return activeChannel.value?.id === channelId && directConversationId.value === null &&
    directMessageStandaloneTarget.value === null && !channelSearch.value &&
    document.visibilityState === 'visible' &&
    (!isMobileNavigationOpen.value || window.matchMedia('(min-width: 768px)').matches);
}

// 上报频道已读游标至服务端，并在响应仍有效且通过 confirmedChatUnread 校验后更新本地未读数
async function acknowledgeDisplayedChannel(
  channelId: number, cursor: number, current: () => boolean
): Promise<void> {
  if (!cursor || !current() || !isVisibleChannel(channelId)) return;
  const request = ++channelReadReceipt;
  try {
    const receipt = await app.runWithContext(() => v2SetChatReadStatus(channelId, cursor));
    if (!current() || request !== channelReadReceipt || pendingChannelRead > cursor || !isVisibleChannel(channelId)) return;
    const unread = confirmedChatUnread(channelId, cursor, receipt);
    if (unread === null) return;
    const channel = allChannels().find(item => item.id === channelId);
    if (channel) channel.unreadCount = unread;
    if (activeChannel.value?.id === channelId) activeChannel.value.unreadCount = unread;
  } catch {
    // Keep the server's previous unread count and retry on the next history refresh.
  }
}

// 防抖（250ms）并串行调度频道已读上报；完成后若期间有新消息到达则继续排程
function scheduleChannelRead(): void {
  const channelId = activeChannel.value?.id;
  if (!channelId || !pendingChannelRead || channelReadTimer || syncingChannelRead ||
      isLoadingMessages.value || !isVisibleChannel(channelId)) return;
  const current = captureChatOwner();
  channelReadTimer = setTimeout(async () => {
    channelReadTimer = undefined;
    if (!current() || !isVisibleChannel(channelId) || isLoadingMessages.value) return;
    const cursor = displayedChatCursor(messages.value.filter(message => message.id <= pendingChannelRead));
    pendingChannelRead = 0;
    if (!cursor) return;
    syncingChannelRead = true;
    try {
      await acknowledgeDisplayedChannel(channelId, cursor, current);
    } finally {
      syncingChannelRead = false;
      scheduleChannelRead();
    }
  }, 250);
}

// 页面回到前台或重复点击当前频道时，若位于第 1 页且可见则刷新最新消息
function refreshVisibleChannel(): void {
  const channelId = activeChannel.value?.id;
  if (channelId && messagePage.value === 1 && isVisibleChannel(channelId)) {
    void app.runWithContext(() => loadMessages(channelId));
  }
}

/**
 * 加载频道消息历史（支持首屏重置与向上翻页加载更早消息，同时复用 channelSearch 检索参数）。
 * - 拉取窗口内启用 liveChannelChanges 收集实时 WS 变更，响应返回后与分页结果合并重放；
 * - 非检索模式的首屏加载若频道可见，自动计算可见最大游标并上报已读。
 */
async function loadMessages(
  channelId: number,
  reset = true
): Promise<void> {
  if (isLoadingMessages.value && !reset) return;
  const request = ++messageRequest;
  const ownsPage = captureChatOwner();
  const query = channelSearch.value;
  const current = () => ownsPage() && request === messageRequest &&
    activeChannel.value?.id === channelId && channelSearch.value === query;
  const changes = new Map<number, ChatMessageType | null>();
  liveChannelChanges = changes;
  isLoadingMessages.value = true;
  failedMessageLoad.value = null;
  try {
    const page = reset ? 1 : messagePage.value + 1;
    const result = await v2ListChatMessages(channelId, {
      page,
      page_size: 50,
      ...query,
    });
    if (!current()) return;
    const mapped = result.items.map(message =>
      mapV2ChatMessage(message, membersById.value)
    );
    const displayedIds = new Set(messages.value.map(message => message.id));
    let next = reset ? mapped : [
      ...mapped.filter(message => !displayedIds.has(message.id)),
      ...messages.value
    ];
    // 重放拉取期间收到的实时 WS 消息更新或删除墓碑，保证视图最终一致
    for (const [id, change] of changes) {
      next = change === null ? next.filter(message => message.id !== id) : replaceChatMessage(next, change);
    }
    messages.value = next;
    messagePage.value = page;
    hasMoreMessages.value = result.meta?.has_next ?? false;
    if (reset && !query) {
      const cursor = displayedChatCursor(next);
      if (cursor && isVisibleChannel(channelId)) {
        if (pendingChannelRead <= cursor) pendingChannelRead = 0;
        void acknowledgeDisplayedChannel(channelId, cursor, current);
      }
    }
  } catch {
    if (current()) failedMessageLoad.value = reset;
  } finally {
    if (liveChannelChanges === changes) liveChannelChanges = null;
    if (ownsPage() && request === messageRequest) {
      isLoadingMessages.value = false;
      scheduleChannelRead();
    }
  }
}

// 频道消息拉取失败后的重试入口，沿用失败时的 reset 模式（重置首屏或继续翻页）
function retryChannelHistory(): void {
  const channelId = activeChannel.value?.id;
  const reset = failedMessageLoad.value;
  if (channelId === undefined || reset === null || isLoadingMessages.value) return;
  void app.runWithContext(() => loadMessages(channelId, reset));
}

/**
 * 分页拉取私信会话列表：
 * - 若请求的非首页页码返回为空（例如尾页会话被删光），自动回退至第 1 页重新拉取；
 * - 校验响应 meta.page 与目标页一致，防止并发翻页造成列表错页。
 */
async function loadDirectConversations(
  showLoading = true,
  page = requestedDirectListPage
): Promise<void> {
  const request = ++conversationListRequest;
  const ownsPage = captureChatOwner();
  const current = () => ownsPage() && request === conversationListRequest;
  requestedDirectListPage = page;
  if (showLoading) {
    isLoadingDirectConversations.value = true;
  }
  try {
    const readPage = (target: number) => app.runWithContext(() => v2ListDirectConversations({ page: target, page_size: 20 }));
    let result = await readPage(page);
    if (!current()) return;
    if (page > 1 && !result.items.length) {
      page = 1;
      result = await readPage(page);
      if (!current()) return;
    }
    if (result.meta?.page !== page) throw Error('UNEXPECTED_DIRECT_CONVERSATION_PAGE');
    directConversations.value = sortDirectConversations(
      result.items
    );
    directListPage.value = requestedDirectListPage = page;
    hasMoreDirectConversations.value = result.meta.has_next === true;
  } catch {
    if (current()) {
      requestedDirectListPage = directListPage.value;
      toast.error(t('chat.feedback.loadDirectConversationsFailed'));
    }
  } finally {
    if (current()) {
      isLoadingDirectConversations.value = false;
    }
  }
}

/**
 * 拉取指定私信会话的消息列表（统一支持初次清空加载、向上加载更早历史 older、断线重连后台增量刷新 background）。
 * 拉取时固定 mark_read: false，已读上报交由视口可见性监听器与 scheduleDirectRead 精确控制；
 * 响应返回后通过 reconcileDirectHistory 将拉取结果与实时 WS 变更 liveDirectChanges 合并。
 */
async function loadDirectMessagesForConversation(
  conversationId: number,
  clear = true,
  older = false,
  background = false
): Promise<void> {
  if (older && (loadingOlderDirectMessages.value || isLoadingDirectMessages.value || !hasOlderDirectMessages.value)) return;
  const request = ++conversationRequest;
  const ownsPage = captureChatOwner();
  const query = directSearch.value;
  const current = () => ownsPage() && request === conversationRequest &&
    directConversationId.value === conversationId && directSearch.value === query;
  const changes = new Map<number, V2DirectMessage | null>();
  liveDirectChanges = changes;
  const page = older ? directHistoryPage.value + 1 : 1;
  if (clear) directMessages.value = [];
  if (older) loadingOlderDirectMessages.value = true;
  else if (!background) {
    loadingOlderDirectMessages.value = false;
    isLoadingDirectMessages.value = true;
    if (clear) {
      directHistoryPage.value = 1;
      hasOlderDirectMessages.value = false;
    }
  }
  try {
    const result = await app.runWithContext(() => v2ListDirectMessages(conversationId, { page, page_size: 20, mark_read: false, ...query }));
    if (!current()) return;
    if (result.meta?.page !== page) throw Error('UNEXPECTED_DIRECT_HISTORY_PAGE');
    const pageIds = background ? new Set(result.items.map(message => message.message_id)) : null;
    const retained = pageIds ? directMessages.value.filter(message => !pageIds.has(message.message_id))
      : older ? directMessages.value : [];
    directMessages.value = reconcileDirectHistory(result.items, retained, changes);
    if (!background || directHistoryPage.value === 1) {
      directHistoryPage.value = page;
      hasOlderDirectMessages.value = result.meta.has_next === true;
    }
  } catch {
    if (current() && !background) toast.error(t('chat.feedback.loadDirectMessagesFailed'));
  } finally {
    if (liveDirectChanges === changes) liveDirectChanges = null;
    if (current()) {
      isLoadingDirectMessages.value = false;
      loadingOlderDirectMessages.value = false;
      scheduleDirectRead();
    }
  }
}

// 将服务端返回的私信已读回执应用到本地，校验本人与对方已读游标单调不回退并同步会话列表未读数
function applyDirectReadStatus(status: V2DirectReadStatus): void {
  if (status.conversation_id === directConversationId.value) {
    const prior = directReadStatus.value;
    if ((status.last_read_message_id ?? 0) < (prior?.last_read_message_id ?? 0) ||
        (status.participant_last_read_message_id ?? 0) < (prior?.participant_last_read_message_id ?? 0)) return;
    directReadStatus.value = status;
  }
  directConversations.value = directConversations.value.map(conversation =>
    conversation.conversation_id === status.conversation_id ? { ...conversation, unread_count: status.unread_count } : conversation);
}

// 主动拉取指定会话的最新已读游标（用于打开会话、断线恢复及收到 direct_read_updated 推送）
async function refreshDirectReadStatus(conversationId: number): Promise<void> {
  const owner = captureChatOwner();
  const active = conversationId === directConversationId.value;
  const request = active ? ++directReadRequest : null;
  try {
    const status = await app.runWithContext(() => v2GetDirectReadStatus(conversationId));
    if (!owner() || request !== null && (conversationId !== directConversationId.value || request !== directReadRequest)) return;
    applyDirectReadStatus(status);
  } catch { /* The current state is refreshed on the next successful read or reconnect. */ }
}

// 判定私信内容区当前是否真正可见（页面前台、非搜索过滤态、独立视口或抽屉已打开且移动端未停留在导航栏）
function directIsVisible(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'visible' &&
    directSearch.value === null &&
    (directSheetOpen.value || directMessageStandaloneTarget.value !== null) &&
    (!isMobileNavigationOpen.value || window.matchMedia('(min-width: 768px)').matches);
}

// 由视口观察器回调触发：推进待上报的最高可见对方私信 ID 并调度防抖提交
function markVisibleDirectMessage(id: number): void {
  pendingDirectRead = Math.max(id, pendingDirectRead);
  scheduleDirectRead();
}

// 防抖（250ms）并串行上报私信已读游标至服务端；提交完成后若期间又滚动到更新消息则续接下一轮
function scheduleDirectRead(): void {
  const conversationId = directConversationId.value;
  if (!conversationId || pendingDirectRead <= (directReadStatus.value?.last_read_message_id ?? 0) ||
      directReadTimer || activeDirectReadWrite !== null || !directIsVisible()) return;
  const owner = captureChatOwner();
  const selection = directSelectionRevision;
  const current = () => owner() && selection === directSelectionRevision && conversationId === directConversationId.value;
  directReadTimer = setTimeout(async () => {
    directReadTimer = undefined;
    if (!current() || !directIsVisible()) return;
    const cursor = pendingDirectRead;
    pendingDirectRead = 0;
    if (cursor <= (directReadStatus.value?.last_read_message_id ?? 0) ||
        !directMessages.value.some(message => message.message_id === cursor)) return;
    const request = ++directReadRequest;
    activeDirectReadWrite = request;
    try {
      const status = await app.runWithContext(() => v2SetDirectReadStatus(conversationId, cursor));
      if (current()) applyDirectReadStatus(status);
    } catch { /* A future visible cursor or reconnect can refresh the read position. */ }
    finally {
      if (activeDirectReadWrite === request) activeDirectReadWrite = null;
      if (current()) scheduleDirectRead();
    }
  }, 250);
}

function loadOlderDirectMessages(): void {
  const conversationId = directConversationId.value;
  if (conversationId !== null) void loadDirectMessagesForConversation(conversationId, false, true);
}

// 切换至指定私信会话的独立视图：先清空旧私信上下文，同步会话元数据与移动端内容区后拉取消息
async function openDirectConversation(
  conversation: V2DirectConversation
): Promise<void> {
  exitDirectMessageView();
  upsertDirectConversation(conversation);
  directConversationId.value = conversation.conversation_id;
  directMessageTargetId.value = conversation.participant.user_id;
  directMessageStandaloneTarget.value =
    mapV2DirectConversationMember(conversation);
  showMobileContent();
  await loadDirectMessagesForConversation(
    conversation.conversation_id
  );
}

function directMessageQueryUserId(): number | null {
  const raw = route.query.dm;
  const value = Array.isArray(raw) ? raw[0] : raw;
  const id = Number(value ?? 0);
  return Number.isInteger(id) && id > 0 ? id : null;
}

// 消费完 URL 中的 dm / conversation 一次性深链参数后使用 router.replace 清理地址栏
function clearDirectMessageQuery(): void {
  if (!('dm' in route.query) && !('conversation' in route.query)) return;
  const query = { ...route.query };
  delete query.dm;
  delete query.conversation;
  void router.replace({
    path: route.path,
    query
  });
}

function cancelDirectLinkLookup(): void {
  directLinkRequest++;
  directLinkStatus.value = null;
  clearDirectMessageQuery();
}

function retryDirectLinkLookup(): void {
  void app.runWithContext(openDirectMessageFromQuery);
}

/**
 * 解析并打开 URL 查询参数指定的私信目标：
 * - ?conversation=<id>：按会话 ID 精准查找对应会话（支持加载提示与失败重试），命中后进入独立私信视图；
 * - ?dm=<userId>：拒绝给自己发私信，调用 v2CreateDirectConversation 获取/创建会话并打开。
 */
async function openDirectMessageFromQuery(): Promise<void> {
  const current = captureChatOwner();
  const selection = directSelectionRevision;
  const rawConversation = route.query.conversation;
  if (rawConversation !== undefined) {
    const conversationId = notificationTargetId(rawConversation);
    if (conversationId === null) {
      cancelDirectLinkLookup();
      toast.error(t('chat.feedback.openDirectConversationFailed'));
      return;
    }
    const request = ++directLinkRequest;
    const stillCurrent = () => current() && selection === directSelectionRevision &&
      request === directLinkRequest && route.query.conversation === rawConversation;
    directLinkStatus.value = 'loading';
    showMobileNavigation();
    try {
      const result = await v2ListDirectConversations({ conversation_id: conversationId, page: 1, page_size: 1 });
      if (!stillCurrent()) return;
      const conversation = result.items.length === 1 ? result.items[0] : undefined;
      if (conversation?.conversation_id !== conversationId) {
        directLinkStatus.value = 'failed';
        return;
      }
      clearDirectMessageQuery();
      await openDirectConversation(conversation);
    } catch {
      if (stillCurrent()) directLinkStatus.value = 'failed';
    }
    return;
  }
  directLinkRequest++;
  directLinkStatus.value = null;
  const targetUserId = directMessageQueryUserId();
  if (!targetUserId) return;
  const originalTarget = route.query.dm;
  const sameQuery = () => current() && route.query.dm === originalTarget && route.query.conversation === undefined;
  if (targetUserId === currentUserId.value) {
    toast.error(t('chat.feedback.cannotMessageSelf'));
    clearDirectMessageQuery();
    return;
  }

  try {
    const conversation = await v2CreateDirectConversation({
      target_user_id: targetUserId
    });
    if (!sameQuery() || selection !== directSelectionRevision) return;
    await openDirectConversation(conversation);
    if (sameQuery()) await loadDirectConversations(false);
  } catch {
    if (sameQuery() && selection === directSelectionRevision) toast.error(t('chat.feedback.loadDirectMessagesFailed'));
  } finally {
    if (sameQuery()) clearDirectMessageQuery();
  }
}

/**
 * 拉取当前群组的全部频道并重组为分类列表：
 * - 对比 observedMuteRevision 与 confirmedMutes，确保刷新过程中本地刚确认的静音状态不被旧响应回滚；
 * - 从可发言的文本/公告频道中按优先级（指定 preferredChannelId > 原激活频道 > 首项）确定 activeChannel。
 */
async function refreshChannels(
  preferredChannelId?: number
): Promise<void> {
  if (!activeGroup.value) return;
  const groupId = activeGroup.value.id;
  const current = captureChatOwner();
  const request = ++channelsRequest;
  const observedMuteRevision = muteRevision;
  const channels = await v2ListChatChannels(groupId);
  if (!current() || activeGroup.value?.id !== groupId || request !== channelsRequest) return;
  channelCategories.value = buildChatChannelCategories(channels);
  for (const channel of allChannels()) {
    const confirmed = confirmedMutes.get(channel.id);
    if (confirmed && confirmed.revision > observedMuteRevision) channel.isMuted = confirmed.muted;
  }

  const availableChannels = allChannels().filter(
    channel =>
      channel.type === 'text' ||
      channel.type === 'announcement'
  );
  const nextChannel =
    availableChannels.find(
      channel => channel.id === preferredChannelId
    ) ??
    availableChannels.find(
      channel => channel.id === activeChannel.value?.id
    ) ??
    availableChannels[0] ??
    null;

  activeChannel.value = nextChannel;
}

// 切换并加载指定群组：重置旧群组状态、记忆至 localStorage、并行拉取成员与频道列表，再加载默认激活频道消息
async function loadGroup(group: ChatGroupVM): Promise<Channel | null> {
  const request = ++groupRequest;
  const owner = captureChatOwner();
  if (activeGroup.value?.id !== group.id) {
    activeChannel.value = null;
    channelCategories.value = [];
    messages.value = [];
    members.value = [];
    channelSearch.value = null;
  }
  activeGroup.value = group;
  const current = () => owner() && groupRequest === request && activeGroup.value?.id === group.id;
  writeLastChatGroupId(group.id);
  loadingGroupChannels.value = true;
  channelLoadFailed.value = false;
  void v2ListChatMembers(group.id).then(items => {
    if (current()) members.value = items.map(mapV2ChatMember);
  }).catch(() => {
    if (current()) members.value = [];
  });
  try {
    await refreshChannels();
  } catch {
    if (current()) channelLoadFailed.value = true;
    return null;
  } finally {
    if (current()) loadingGroupChannels.value = false;
  }
  if (!current()) return null;

  if (activeChannel.value) {
    const channelId = activeChannel.value.id;
    await app.runWithContext(() => loadMessages(channelId));
  }
  return current() ? activeChannel.value : null;
}

function retryGroupChannels(): void {
  if (activeGroup.value && !loadingGroupChannels.value) void loadGroup(activeGroup.value);
}

// 聊天工作台冷启动/切换账号后的总引导流程：并行加载首集群组与私信会话，随后自动打开上次或首个群组
async function loadChat(): Promise<void> {
  const current = captureChatOwner();
  const request = ++chatRequest;
  const valid = () => current() && request === chatRequest;
  isLoading.value = true;
  loadingMoreGroups.value = false;
  errorMessage.value = '';
  try {
    const [result] = await Promise.all([
      v2ListChatGroups({
        page: 1,
        page_size: 20
      }),
      loadDirectConversations()
    ]);
    if (!valid()) return;
    groups.value = result.items.map(mapV2ChatGroup);
    groupPage.value = 1;
    hasMoreGroups.value = result.meta?.page === 1 && result.meta.has_next === true;
    const nextGroup = preferredChatGroup();
    if (nextGroup) {
      await app.runWithContext(() => loadGroup(nextGroup));
    }
  } catch {
    if (valid()) errorMessage.value = t('chat.feedback.loadFailed');
  } finally {
    if (valid()) isLoading.value = false;
  }
}

// 分页加载更多群组并按 group_id 去重合并
async function loadMoreGroups(): Promise<void> {
  if (isLoading.value || loadingMoreGroups.value || !hasMoreGroups.value) return;
  const ownsPage = captureChatOwner();
  const request = chatRequest;
  const current = () => ownsPage() && request === chatRequest;
  const page = groupPage.value + 1;
  loadingMoreGroups.value = true;
  try {
    const result = await v2ListChatGroups({ page, page_size: 20 });
    if (!current()) return;
    if (result.meta?.page !== page) throw Error('UNEXPECTED_CHAT_GROUP_PAGE');
    const unique = new Map(groups.value.map(group => [group.id, group]));
    for (const row of result.items) unique.set(row.group_id, mapV2ChatGroup(row));
    groups.value = [...unique.values()];
    groupPage.value = page;
    hasMoreGroups.value = result.meta.has_next === true;
  } catch {
    if (current()) toast.error(t('chat.feedback.loadFailed'));
  } finally {
    if (current()) loadingMoreGroups.value = false;
  }
}

// B22 聊天发现扩展（全局消息检索、通话历史、消息串）与 B23 AI 频道摘要功能开关及弹窗状态
const b22DiscoveryEnabled = computed(() =>
  isB22ChatDiscoveryEnabled(useRuntimeConfig().public)
);
const b22GlobalSearchOpen = ref(false);
const b22CallHistoryOpen = ref(false);
const b22ThreadRootMessageId = ref<number | null>(null);

const b23AiReadingEnabled = computed(() =>
  isB23AiReadingEnabled(useRuntimeConfig().public)
);
const b23ChannelDigestOpen = ref(false);

// 切换频道时自动关闭当前频道绑定的消息串与 AI 摘要弹窗
watch(
  () => activeChannel.value?.id,
  () => {
    b22ThreadRootMessageId.value = null;
    b23ChannelDigestOpen.value = false;
  }
);

// 打开指定消息对应的 B22 消息串侧窗
function handleOpenMessageThread(message: ChatMessageType): void {
  if (!b22DiscoveryEnabled.value || !activeChannel.value) return;
  b22ThreadRootMessageId.value = message.id;
}

// 在消息串中成功回复后，若主视图仍停留在同频道且非检索态则同步并入主消息流
function handleThreadReplied(created: V2ChatMessage): void {
  if (
    !activeChannel.value ||
    created.channel_id !== activeChannel.value.id ||
    channelSearch.value !== null
  ) {
    return;
  }
  upsertMessage(mapV2ChatMessage(created, membersById.value));
}

// B22 全局搜索命中跳转：按命中类型切至对应群组频道或私信会话；若当前本地列表中无目标则提示无法直达
async function handleSelectGlobalSearchHit(
  hit: B22ChatGlobalSearchHit
): Promise<void> {
  if (hit.kind === 'channel' && hit.channel_id !== null) {
    const targetChannel = chatChannels.value.find(
      item => item.id === hit.channel_id
    );
    if (!targetChannel) {
      toast.info(t('b22.search.jumpNotice'));
      return;
    }
    b22GlobalSearchOpen.value = false;
    navTab.value = 'groups';
    await handleSelectChannel(targetChannel);
    return;
  }
  if (hit.kind === 'direct' && hit.conversation_id !== null) {
    const conversation = directConversations.value.find(
      item => item.conversation_id === hit.conversation_id
    );
    if (!conversation) {
      toast.info(t('b22.search.jumpNotice'));
      return;
    }
    b22GlobalSearchOpen.value = false;
    navTab.value = 'direct';
    await openDirectConversation(conversation);
  }
}

async function handleSelectCallConversation(
  conversationId: number
): Promise<void> {
  const conversation = directConversations.value.find(
    item => item.conversation_id === conversationId
  );
  if (!conversation) {
    toast.info(t('b22.search.jumpNotice'));
    return;
  }
  b22CallHistoryOpen.value = false;
  navTab.value = 'direct';
  await openDirectConversation(conversation);
}
// 切换激活频道：退出独立私信视口、关闭移动端导航；若重复选中当前频道仅刷新可见消息
async function handleSelectChannel(
  channel: Channel
): Promise<void> {
  exitDirectMessageView();
  showMobileContent();
  if (activeChannel.value?.id === channel.id) {
    refreshVisibleChannel();
    return;
  }
  activeChannel.value = channel;
  channelSearch.value = null;
  await loadMessages(channel.id);
}

async function handleSelectGroup(groupId: number): Promise<void> {
  const group = groups.value.find(item => item.id === groupId);
  if (!group) return;

  exitDirectMessageView();

  if (group.id === activeGroup.value?.id && !channelLoadFailed.value) return;
  await loadGroup(group);
}

/**
 * 串行上传聊天附件并返回私密媒体 ID 列表：
 * - 命中 uploadedChannelAttachments（同 File 且同 authRevision）时直接复用已上传 ID，避免发送失败重试产生孤儿文件；
 * - 依据功能开关路由至 B13 进度上传器或标准 v2UploadMedia；
 * - 严格校验返回回执符合聊天私密媒体约束且不含重复媒体 ID。
 */
async function uploadAttachments(
  files: File[],
  authRevision: number,
  signal: AbortSignal,
  current: () => boolean
): Promise<number[] | null> {
  const mediaIds: number[] = [];
  for (const file of files) {
    if (!current()) return null;
    const uploaded = uploadedChannelAttachments.get(file);
    let id = uploaded?.authRevision === authRevision ? uploaded.id : undefined;
    if (id === undefined) {
      const form = new FormData();
      form.append('file', file);
      form.append('alt_text', file.name);
      form.append('access_scope', 'chat');
      const media = b13Upload.isEnabled.value
        ? await app.runWithContext(() => b13Upload.uploadMediaFile({
            file,
            accessScope: 'chat',
            altText: file.name,
            signal
          }))
        : await app.runWithContext(() => v2UploadMedia(form, signal));
      if (!current()) return null;
      if (!media || media.thumbnail_url !== null || !isPrivateMediaContent(media.media_id, media.public_url)) {
        throw new Error('INVALID_CHAT_ATTACHMENT_RECEIPT');
      }
      id = media.media_id;
    }
    if (mediaIds.includes(id)) throw new Error('DUPLICATE_CHAT_ATTACHMENT');
    uploadedChannelAttachments.set(file, { id, authRevision });
    mediaIds.push(id);
  }
  return mediaIds;
}

/**
 * 发送群组频道消息（含可选附件与回复引用）：
 * - 停止正在输入广播，按当前 channelComposerRevision 锁定发送上下文并支持中断上传；
 * - 严格核验服务端返回回执的频道/发送者/附件数量与私密地址匹配，随后并入消息流并清除对应附件缓存。
 */
async function handleSendMessage(
  content: string,
  attachments: File[] = [],
  replyToMessageId?: number
): Promise<boolean> {
  if (
    !activeChannel.value ||
    channelSearch.value !== null ||
    isSending.value ||
    !canSendActiveChannel.value
  ) {
    return false;
  }
  channelTyping.stop();
  const channelId = activeChannel.value.id;
  const actorId = currentUserId.value;
  const revision = channelComposerRevision.value;
  const authRevision = preferenceStore.authRevision();
  const ownsPage = captureChatOwner();
  const current = () => ownsPage() && channelComposerRevision.value === revision;
  const upload = new AbortController();
  channelAttachmentUpload = upload;
  isSending.value = true;
  try {
    const mediaIds = await uploadAttachments(attachments, authRevision, upload.signal, current);
    if (channelAttachmentUpload === upload) channelAttachmentUpload = null;
    if (!mediaIds || !current()) return false;
    const created = await app.runWithContext(() => v2CreateChatMessage(
      channelId,
      {
        content,
        media_ids: mediaIds,
        reply_to_message_id: replyToMessageId ?? null
      }
    ));
    if (!current()) return false;
    if (!created || created.channel_id !== channelId || created.author?.user_id !== actorId ||
        !Number.isSafeInteger(created.message_id) || created.message_id <= 0 ||
        !Array.isArray(created.media) || created.media.length !== mediaIds.length ||
        mediaIds.some(id => !created.media.some(media =>
          media.media_id === id && isPrivateMediaContent(id, media.public_url)))) {
      throw new Error('INVALID_CHAT_SEND_RECEIPT');
    }
    if (!channelSearch.value) upsertMessage(mapV2ChatMessage(created, membersById.value));
    updateChannelPreview(created, true);
    for (const file of attachments) uploadedChannelAttachments.delete(file);
    toast.success(t('chat.feedback.sent'));
    return true;
  } catch {
    if (current()) toast.error(t('chat.feedback.sendFailed'));
    return false;
  } finally {
    if (channelAttachmentUpload === upload) channelAttachmentUpload = null;
    if (channelComposerRevision.value === revision) isSending.value = false;
    if (b13Upload.activeProgress.value?.stage === 'completed') b13Upload.resetProgress();
  }
}

// 切换频道消息的表情回应：使用 pendingChannelReactions 防止对同一消息并发点击
async function handleReact(
  messageId: number,
  emoji: string
): Promise<void> {
  const scope = captureChannelMessageWrite();
  const message = messages.value.find(item => item.id === messageId);
  if (!scope.current() || !message || pendingChannelReactions.has(messageId)) return;
  const reacted = message.reactions?.some(
    reaction => reaction.emoji === emoji && reaction.reacted
  );
  pendingChannelReactions.add(messageId);
  try {
    const updated = reacted
      ? await v2DeleteChatReaction(messageId, { emoji })
      : await v2CreateChatReaction(messageId, { emoji });
    if (!scope.current()) return;
    if (!scope.confirms(updated)) throw new Error('Unexpected chat reaction scope');
    const visible = messages.value.find(item => item.id === messageId);
    if (visible) {
      const reactions = mapV2ChatMessage(updated, membersById.value).reactions;
      upsertMessage({ ...visible, reactions });
    }
  } catch {
    if (scope.current()) toast.error(t('chat.feedback.reactionFailed'));
  } finally {
    if (scope.current()) pendingChannelReactions.delete(messageId);
  }
}

// 删除指定频道消息，成功后更新本地列表并刷新频道最新消息摘要
async function handleDeleteMessage(
  messageId: number
): Promise<void> {
  const scope = captureChannelMessageWrite();
  if (!scope.current() || !messages.value.some(message => message.id === messageId)) return;
  try {
    await v2DeleteChatMessage(messageId);
    if (!scope.current()) return;
    removeChannelMessage(messageId);
    toast.success(t('chat.feedback.deleted'));
    void refreshChannels().catch(() => undefined);
  } catch {
    if (scope.current()) toast.error(t('chat.feedback.deleteFailed'));
  }
}

// 捕获频道消息写操作作用域：既用于校验响应回来时页面仍处于原群组/频道/输入代次，也用于验证返回消息归属一致
function captureChannelMessageWrite() {
  const owner = captureChatOwner();
  const revision = channelComposerRevision.value;
  const groupId = activeGroup.value?.id;
  const channelId = activeChannel.value?.id;
  const current = () => owner() && channelId !== undefined && groupId !== undefined &&
    revision === channelComposerRevision.value && activeGroup.value?.id === groupId &&
    activeChannel.value?.id === channelId;
  const confirms = (message: V2ChatMessage) => message.channel_id === channelId && message.group_id === groupId;
  return { current, confirms };
}

// 行内编辑本人发送的文本频道消息（通过浏览器 prompt 获取新文案并校验归属作用域）
async function handleEditMessage(
  message: ChatMessageType
): Promise<void> {
  const scope = captureChannelMessageWrite();
  if (!import.meta.client || !scope.current() || message.author.id !== currentUserId.value ||
      message.type !== 'text') return;
  const content = window
    .prompt(t('chat.prompts.messageContent'), message.content)
    ?.trim();
  if (!content || content === message.content) return;

  try {
    const updated = await v2UpdateChatMessage(message.id, {
      content
    });
    if (!scope.current()) return;
    if (!scope.confirms(updated)) throw new Error('Unexpected chat message scope');
    const visible = messages.value.find(item => item.id === message.id);
    if (!visible) return;
    const result = mapV2ChatMessage(updated, membersById.value);
    upsertMessage({ ...visible, content: result.content, editedAt: result.editedAt });
    toast.success(t('chat.feedback.messageUpdated'));
  } catch {
    if (scope.current()) toast.error(t('chat.feedback.updateMessageFailed'));
  }
}

// 管理员切换频道消息的置顶/取消置顶状态
async function handlePinMessage(messageId: number): Promise<void> {
  const scope = captureChannelMessageWrite();
  const message = messages.value.find(
    message => message.id === messageId
  );
  if (!scope.current() || !message?.canPin) return;

  try {
    const updated = await v2SetChatMessagePinStatus(messageId, {
      is_pinned: !message.isPinned
    });
    if (!scope.current()) return;
    if (!scope.confirms(updated)) throw new Error('Unexpected chat message scope');
    const visible = messages.value.find(item => item.id === messageId);
    if (!visible) return;
    upsertMessage({ ...visible, isPinned: updated.is_pinned });
    toast.success(
      updated.is_pinned
        ? t('chat.feedback.pinned')
        : t('chat.feedback.unpinned')
    );
  } catch {
    if (scope.current()) toast.error(t('chat.feedback.pinFailed'));
  }
}

function handleCreateChannel(categoryId: number | null): void {
  if (!canManage.value || channelWriteBusy.value) return;
  editingChannelId.value = null;
  createChannelName.value = '';
  channelCategory.value = categoryId === null ? '' : findCategoryName(categoryId);
  channelPrivate.value = false;
  createChannelDialogOpen.value = true;
}

function captureChannelWrite(): () => boolean {
  const owner = captureChatOwner();
  const revision = channelWriteRevision;
  return () => owner() && revision === channelWriteRevision;
}

// 提交新建或编辑频道表单：成功后刷新频道列表，新建频道时自动切换并加载该新频道消息
async function submitChannel(): Promise<void> {
  const group = activeGroup.value;
  const target = editingChannelId.value;
  if (!group?.canManage || !canSubmitCreateChannel.value) return;
  if (target !== null && !allChannels().some(channel => channel.id === target)) return;
  const current = captureChannelWrite();
  const payload = {
    name: createChannelName.value.trim(),
    category: channelCategory.value.trim(),
    is_private: channelPrivate.value
  };

  channelWriteBusy.value = true;
  let confirmed = false;
  try {
    const result = target === null
      ? await v2CreateChatChannel(group.id, { ...payload, type: 'text' })
      : await v2UpdateChatChannel(target, payload);
    if (!current()) return;
    if (result.group_id !== group.id) throw new Error('Unexpected chat channel group');
    confirmed = true;
    createChannelDialogOpen.value = false;
    toast.success(t(target === null ? 'chat.feedback.channelCreated' : 'chat.feedback.channelUpdated'));
    const previousChannel = activeChannel.value?.id;
    await refreshChannels(target === null ? result.channel_id : undefined);
    if (!current()) return;
    if (activeChannel.value && activeChannel.value.id !== previousChannel) {
      await loadMessages(activeChannel.value.id);
    }
  } catch {
    if (current()) toast.error(t(confirmed ? 'chat.feedback.loadFailed' :
      target === null ? 'chat.feedback.createChannelFailed' : 'chat.feedback.updateChannelFailed'));
  } finally {
    if (current()) channelWriteBusy.value = false;
  }
}

function handleEditChannel(channel: Channel): void {
  if (!canManage.value || channelWriteBusy.value) return;
  const category = channelCategories.value.find(item => item.channels.some(item => item.id === channel.id));
  if (!category) return;
  editingChannelId.value = channel.id;
  createChannelName.value = channel.name;
  channelCategory.value = category.name;
  channelPrivate.value = channel.isPrivate === true;
  createChannelDialogOpen.value = true;
}

// 管理员删除频道：确认后立即从本地分类移除；若删除的是当前激活频道则清空消息并自动回退至刷新后的默认频道
async function handleDeleteChannel(
  channelId: number
): Promise<void> {
  if (!import.meta.client || !canManage.value || channelWriteBusy.value ||
      !allChannels().some(channel => channel.id === channelId)) return;
  if (!window.confirm(t('chat.prompts.deleteChannel'))) return;

  const current = captureChannelWrite();
  channelWriteBusy.value = true;
  let confirmed = false;
  try {
    await v2DeleteChatChannel(channelId);
    if (!current()) return;
    confirmed = true;
    for (const category of channelCategories.value) {
      category.channels = category.channels.filter(channel => channel.id !== channelId);
    }
    toast.success(t('chat.feedback.channelDeleted'));
    const deletedActive = activeChannel.value?.id === channelId;
    if (deletedActive) {
      messages.value = [];
      activeChannel.value = null;
    }
    await refreshChannels();
    if (!current()) return;
    if (deletedActive && activeChannel.value) {
      await loadMessages(activeChannel.value.id);
    }
  } catch {
    if (current()) toast.error(t(confirmed ? 'chat.feedback.loadFailed' : 'chat.feedback.deleteChannelFailed'));
  } finally {
    if (current()) channelWriteBusy.value = false;
  }
}

// 切换指定频道（默认当前激活频道）的静音状态：按频道维度加锁并在 confirmedMutes 中登记版本号防刷新回滚
async function handleToggleChannelMute(
  channelId?: number
): Promise<void> {
  const targetId = channelId ?? activeChannel.value?.id;
  if (!targetId || muteRequests.has(targetId)) return;
  const channel = allChannels().find(item => item.id === targetId);
  if (!channel) return;
  const ownsPage = captureChatOwner();
  const request = new AbortController();
  const current = () => ownsPage() && muteRequests.get(targetId) === request;
  muteRequests.set(targetId, request);
  try {
    const { is_muted: muted } = await v2SetChatChannelMuteStatus(targetId, !channel.isMuted, request.signal);
    if (!current()) return;
    confirmedMutes.set(targetId, { muted, revision: ++muteRevision });
    const listedChannel = allChannels().find(item => item.id === targetId);
    if (listedChannel) listedChannel.isMuted = muted;
    if (activeChannel.value?.id === targetId) {
      activeChannel.value.isMuted = muted;
    }
    toast.success(
      muted
        ? t('chat.feedback.channelMuted')
        : t('chat.feedback.channelUnmuted')
    );
  } catch {
    if (current()) toast.error(t('chat.feedback.muteFailed'));
  } finally {
    if (muteRequests.get(targetId) === request) muteRequests.delete(targetId);
  }
}

function clearMuteRequests(): void {
  for (const request of muteRequests.values()) request.abort();
  muteRequests.clear();
  confirmedMutes.clear();
}

// 应用或清空频道消息搜索过滤器，触发搜索时立即停止正在输入提示并重新拉取列表
function handleSearch(filters: ChatMessageFilters | null): void {
  if (!filters && !channelSearch.value) return;
  channelSearch.value = filters;
  if (filters) channelTyping.stop();
  const channelId = activeChannel.value?.id;
  if (channelId !== undefined) void loadMessages(channelId);
}

// 应用或清空私信搜索过滤器，同时取消待上报的私信已读定时器避免检索结果触发误标记已读
function handleDirectSearch(filters: ChatMessageFilters | null): void {
  if (!filters && !directSearch.value) return;
  directSearch.value = filters;
  clearTimeout(directReadTimer);
  directReadTimer = undefined;
  pendingDirectRead = 0;
  if (filters) directTyping.stop();
  const id = directConversationId.value;
  if (id !== null) void loadDirectMessagesForConversation(id);
}

function toggleStandaloneDirectSearch(): void {
  standaloneDirectSearchOpen.value = !standaloneDirectSearchOpen.value;
  if (!standaloneDirectSearchOpen.value) handleDirectSearch(null);
}

function clearInviteSearch(): void {
  if (inviteSearchTimer) clearTimeout(inviteSearchTimer);
  inviteSearchTimer = null;
  inviteSearchRequest?.abort();
  inviteSearchRequest = undefined;
  isSearchingInviteUsers.value = false;
  inviteUsers.value = [];
}

function resetInviteDialog(): void {
  clearInviteSearch();
  inviteSubmitRequest?.abort();
  inviteSubmitRequest = undefined;
  isCreatingInvite.value = false;
  inviteResultUnknown.value = false;
  selectedInvitee.value = null;
  createdInvite.value = null;
  inviteSearchQuery.value = '';
  inviteMessage.value = '';
}

// 群组邀请弹窗搜索输入防抖（300ms）：输入满 2 个字符后触发用户检索，否则清空候选
function handleInviteSearchInput(): void {
  clearInviteSearch();
  selectedInvitee.value = null;
  createdInvite.value = null;
  const query = inviteSearchQuery.value.trim();
  if (!inviteDialogOpen.value || query.length < 2) return;
  isSearchingInviteUsers.value = true;
  inviteSearchTimer = setTimeout(() => {
    inviteSearchTimer = null;
    void searchInviteUsers(query);
  }, 300);
}

async function searchInviteUsers(query: string): Promise<void> {
  const request = new AbortController();
  inviteSearchRequest = request;
  const ownsPage = captureChatOwner();
  const current = () => ownsPage() && inviteDialogOpen.value && inviteSearchRequest === request;
  try {
    const result = await app.runWithContext(() => v2SearchUsers({
      q: query,
      page: 1,
      pageSize: 12,
      sort: 'popular'
    }, request.signal));
    if (current()) inviteUsers.value = result.items;
  } catch (error) {
    if (!current()) return;
    toast.error(t('chat.feedback.searchUsersFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  } finally {
    if (current()) isSearchingInviteUsers.value = false;
  }
}

function selectInvitee(user: PublicUserVM): void {
  if (isCreatingInvite.value || inviteResultUnknown.value ||
      !inviteCandidates.value.some(candidate => candidate.id === user.id)) return;
  selectedInvitee.value = user;
  createdInvite.value = null;
}

function normalizedPositiveInteger(
  value: number,
  fallback: number
): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(Math.trunc(value), 1);
}

/**
 * 提交群组邀请（支持「指定用户定向邀请」与「多人可用邀请链接」两种模式）：
 * - 校验附言不超过 200 UTF-8 字节并规整使用次数与有效时长为正整数；
 * - 若生成了公开邀请链接则自动写入剪贴板；
 * - 遇到 4xx 确定性错误弹出失败提示，遇到网络超时或 5xx 等不确定结果时置位 inviteResultUnknown 锁定表单以防重复发邀请。
 */
async function submitInvite(): Promise<void> {
  const group = activeGroup.value;
  const invitee = pendingInvitee.value;
  if (!group || !inviteDialogOpen.value || isCreatingInvite.value || inviteResultUnknown.value ||
      invitee === undefined || isSearchingInviteUsers.value) return;
  const message = inviteMessage.value.trim();
  if (new TextEncoder().encode(message).length > 200) {
    toast.error(t('chat.invite.messageTooLong'));
    return;
  }

  const request = new AbortController();
  const ownsPage = captureChatOwner();
  inviteSubmitRequest = request;
  const current = () => ownsPage() && inviteDialogOpen.value && inviteSubmitRequest === request;
  isCreatingInvite.value = true;
  createdInvite.value = null;
  try {
    inviteMaxUses.value = normalizedPositiveInteger(
      inviteMaxUses.value,
      25
    );
    inviteExpireHours.value = normalizedPositiveInteger(
      inviteExpireHours.value,
      168
    );
    const invite = await app.runWithContext(() => v2CreateGroupInvite(group.id, {
      invitee_id: invitee,
      max_uses: invitee === null ? inviteMaxUses.value : 1,
      expire_hours: inviteExpireHours.value,
      message: message || undefined
    }, request.signal));
    if (!current()) return;
    if (!Number.isSafeInteger(invite?.invite_id) || invite.invite_id <= 0 ||
        (invitee === null ? !inviteUrl(invite) : invite.invite_code !== null || invite.invite_url !== null)) {
      throw new Error('Invalid invite receipt');
    }
    createdInvite.value = invite;

    const url = inviteUrl(invite);
    if (url) {
      await copyText(url).catch(() => undefined);
    }
    if (!current()) return;
    toast.success(
      invitee !== null
        ? t('chat.feedback.memberInvited')
        : t('chat.feedback.inviteCreated')
    );
  } catch (error) {
    if (!current()) return;
    const failure = error as {statusCode?: number; status?: number} | null;
    if ([400, 401, 403, 404, 422, 429].includes(failure?.statusCode ?? failure?.status ?? 0)) {
      toast.error(t('chat.feedback.inviteFailed'));
    } else {
      inviteResultUnknown.value = true;
    }
  } finally {
    if (current()) isCreatingInvite.value = false;
  }
}

function handleLoadMore(): void {
  if (!activeChannel.value || !hasMoreMessages.value || failedMessageLoad.value !== null) return;
  void loadMessages(activeChannel.value.id, false);
}

function openMemberProfile(userId: number): void {
  if (!Number.isFinite(userId) || userId <= 0) return;
  void navigateTo(localePath(`/user/${userId}/profile`));
}

// 发起一对一语音或视频通话：优先复用当前私信会话 ID，否则先创建/获取私信会话再交由 useWebRtcCalls 建连
async function startChatCall(member: ChatMember, mode: CallMode): Promise<void> {
  if (member.id === currentUserId.value) return;
  const current = captureChatOwner();
  try {
    const existing = member.id === directMessageTargetId.value ? directConversationId.value : null;
    const id = existing ?? (await app.runWithContext(() => v2CreateDirectConversation({target_user_id:member.id}))).conversation_id;
    if (current()) await calls.start(id,member.id,member.nickname || member.username,mode);
  } catch {
    if (current()) toast.error(t('chat.calls.problem.unavailable'));
  }
}

// 打开与指定成员的私信会话（standalone=true 进入右侧独立私信全屏视图，false 用于 ChatRoom 内侧抽屉）
async function handleOpenDirectMessage(
  member: ChatMember,
  standalone = false
): Promise<void> {
  const owner = captureChatOwner();
  exitDirectMessageView();
  const selection = directSelectionRevision;
  const current = () => owner() && selection === directSelectionRevision;
  directMessageTargetId.value = member.id;
  if (standalone) {
    directMessageStandaloneTarget.value = member;
    showMobileContent();
  }
  isLoadingDirectMessages.value = true;

  try {
    const conversation = await v2CreateDirectConversation({
      target_user_id: member.id
    });
    if (!current()) return;
    directConversationId.value = conversation.conversation_id;
    upsertDirectConversation(conversation);
    await loadDirectMessagesForConversation(
      conversation.conversation_id
    );
  } catch {
    if (current()) toast.error(t('chat.feedback.loadDirectMessagesFailed'));
  } finally {
    if (current()) isLoadingDirectMessages.value = false;
  }
}

// 将抽屉中的私信直接提升为独立私信视图；若目标会话已加载则原地切换避免重复请求
async function handleOpenDirectMessageStandalone(
  member: ChatMember
): Promise<void> {
  if (directMessageTargetId.value === member.id && directConversationId.value) {
    directMessageStandaloneTarget.value = member;
    directSheetOpen.value = false;
    handleDirectSearch(null);
    showMobileContent();
    return;
  }
  await handleOpenDirectMessage(member, true);
}

function onDirectSheetVisibility(open: boolean): void {
  directSheetOpen.value = open;
  if (!open && !directMessageStandaloneTarget.value) exitDirectMessageView();
  if (open) channelTyping.stop();
}

async function handleSelectDirectConversation(
  conversation: V2DirectConversation
): Promise<void> {
  if (directLinkStatus.value) cancelDirectLinkLookup();
  await openDirectConversation(conversation);
}

function closeDirectMessageStandalone(): void {
  exitDirectMessageView();
  showMobileNavigation();
}

// 彻底退出私信上下文：递增版本号使所有在途私信请求失效，中止上传与刷新并重置消息/分页/搜索/回复状态
function exitDirectMessageView(): void {
  directSelectionRevision++;
  directLinkRequest++;
  directLinkStatus.value = null;
  conversationRequest++;
  isSendingDirectMessage.value = false;
  directAttachmentUpload?.abort();
  directAttachmentUpload = null;
  pendingDirectReactions.clear();
  for (const request of directMessageRefreshes.values()) request.abort();
  directMessageRefreshes.clear();
  closeDirectDelete();
  liveDirectChanges = null;
  directMessageStandaloneTarget.value = null;
  directSearch.value = null;
  standaloneDirectSearchOpen.value = false;
  standaloneDirectReplyId.value = null;
  directConversationId.value = null;
  directMessageTargetId.value = null;
  directMessages.value = [];
  directHistoryPage.value = 1;
  hasOlderDirectMessages.value = loadingOlderDirectMessages.value = isLoadingDirectMessages.value = false;
}

// 独立私信视图发送入口：透传当前回复目标，发送成功后自动清空回复引用
async function submitStandaloneDirectMessage(content: string, attachments?: File[]): Promise<boolean> {
  const target = directMessageStandaloneTarget.value;
  if (!target) return false;
  const selection = directSelectionRevision;
  const replyId = standaloneDirectReply.value?.id;
  const sent = await handleSendDirectMessage(target.id, content, attachments, replyId);
  if (sent && selection === directSelectionRevision && standaloneDirectReplyId.value === replyId) {
    standaloneDirectReplyId.value = null;
  }
  return sent;
}

/**
 * 发送私信消息（供独立视图与 ChatRoom 私信抽屉共用）：
 * - 若尚未拿到 conversationId，则先调用 v2CreateDirectConversation 补建会话；
 * - 串行上传附件并校验服务端返回作者归属，随后更新消息流、侧栏会话预览及未读状态。
 */
async function handleSendDirectMessage(
  targetUserId: number,
  content: string,
  attachments: File[] = [],
  replyToMessageId?: number,
): Promise<boolean> {
  if (isSendingDirectMessage.value || isLoadingDirectMessages.value || directSearch.value ||
      directMessageTargetId.value !== targetUserId) return false;
  directTyping.stop();
  const owner = captureChatOwner();
  const selection = directSelectionRevision;
  const authRevision = preferenceStore.authRevision();
  const actorId = currentUserId.value;
  const current = () => owner() && selection === directSelectionRevision &&
    directMessageTargetId.value === targetUserId;
  if (!current()) return false;
  isSendingDirectMessage.value = true;
  const upload = new AbortController();
  directAttachmentUpload = upload;

  try {
    let conversationId = directConversationId.value;
    if (!conversationId) {
      const conversation = await v2CreateDirectConversation({
        target_user_id: targetUserId
      });
      if (!current()) return false;
      conversationId = conversation.conversation_id;
      directConversationId.value = conversationId;
      upsertDirectConversation(conversation);
    }

    const mediaIds = await uploadAttachments(attachments, authRevision, upload.signal, current);
    if (!mediaIds || !current()) return false;
    const created = await v2CreateDirectMessage(conversationId, {
      content,
      media_ids: mediaIds,
      reply_to_message_id: replyToMessageId ?? null,
    }, upload.signal);
    if (!current()) return false;
    if (created.author.user_id !== actorId) throw new Error('INVALID_DIRECT_MESSAGE_AUTHOR');
    for (const file of attachments) uploadedChannelAttachments.delete(file);
    const isActive = directConversationId.value === conversationId;
    if (isActive && !directSearch.value) upsertDirectMessage(created);
    updateDirectConversationPreview(created, isActive);
    void loadDirectConversations(false);
    toast.success(t('chat.feedback.directMessageSent'));
    return true;
  } catch {
    if (current()) toast.error(t('chat.feedback.directMessageFailed'));
    return false;
  } finally {
    if (directAttachmentUpload === upload) directAttachmentUpload = null;
    if (current()) isSendingDirectMessage.value = false;
    if (b13Upload.activeProgress.value?.stage === 'completed') b13Upload.resetProgress();
  }
}

// 页面挂载：订阅 WebSocket 实时事件、绑定标签页可见性监听（触发刷新与已读上报）并启动初始化加载
onMounted(() => {
  unsubscribeRealtime = realtime.subscribe(handleWsMessage);
  document.addEventListener('visibilitychange', refreshVisibleChannel);
  document.addEventListener('visibilitychange', scheduleChannelRead);
  document.addEventListener('visibilitychange', scheduleDirectRead);
  void loadChat();
});

// 私信会话切换时同步清理旧会话的删除弹窗、已读定时器和游标，随后异步拉取新会话的已读状态
watch(directConversationId, () => {
  closeDirectDelete();
  clearTimeout(directReadTimer);
  directReadTimer = undefined;
  pendingDirectRead = 0;
  activeDirectReadWrite = null;
  directReadRequest++;
  directReadStatus.value = null;
}, {flush:'sync'});
watch(directConversationId, id => { if (id !== null) void refreshDirectReadStatus(id); });
// 移动端收起/展开导航栏时：恢复内容区可见触发已读上报，回到列表时立即停止正在输入状态
watch(isMobileNavigationOpen, scheduleDirectRead);
watch(isMobileNavigationOpen, open => {
  if (open) { directTyping.stop(); channelTyping.stop(); }
});
watch([isMobileNavigationOpen, directConversationId, directMessageStandaloneTarget], scheduleChannelRead);
// 切换频道、检索条件或账号归属时同步清空当前频道消息列表与翻页状态，使旧拉取请求失效
watch([() => activeChannel.value?.id, channelSearch, realtime.ownerRevision], () => {
  messageRequest++;
  liveChannelChanges = null;
  isLoadingMessages.value = false;
  failedMessageLoad.value = null;
  messages.value = [];
  messagePage.value = 1;
  hasMoreMessages.value = false;
}, { flush: 'sync' });

// 频道切换或进入检索态时同步取消待上报的频道已读游标
watch([() => activeChannel.value?.id, realtime.ownerRevision, channelSearch], () => {
  clearTimeout(channelReadTimer);
  channelReadTimer = undefined;
  pendingChannelRead = 0;
  channelReadReceipt++;
}, { flush: 'sync' });

// 频道/视口/登录会话变更时同步递增输入代次、清空表情锁并中止在途附件上传与缓存
watch([
  () => activeChannel.value?.id,
  isDirectMessageStandalone,
  realtime.ownerRevision,
  currentUserId,
  () => preferenceStore.preferences.authSession?.sessionId
], () => {
  channelComposerRevision.value++;
  pendingChannelReactions.clear();
  channelAttachmentUpload?.abort();
  channelAttachmentUpload = null;
  uploadedChannelAttachments = new WeakMap();
  isSending.value = false;
}, { flush: 'sync' });

// WebSocket 就绪状态或激活频道变化时同步订阅/退订服务端频道房间
watch(
  [realtime.serverReady, () => activeChannel.value?.id ?? null],
  ([ready, channelId]) => syncChatChannel(ready, channelId),
  {flush: 'sync'}
);

// 账号切换或登出（ownerRevision 变更）时同步彻底清空整个聊天工作台内存状态，防止跨账号数据残留
watch(realtime.ownerRevision, () => {
  directTyping.reset(false);
  channelTyping.reset(false);
  clearMuteRequests();
  activeGroup.value = null;
  loadingGroupChannels.value = false;
  channelLoadFailed.value = false;
  activeChannel.value = null;
  channelCategories.value = [];
  groups.value = [];
  groupPage.value = 1;
  hasMoreGroups.value = loadingMoreGroups.value = false;
  members.value = [];
  messages.value = [];
  directConversations.value = [];
  directListPage.value = requestedDirectListPage = 1;
  hasMoreDirectConversations.value = false;
  exitDirectMessageView();
  isLoadingMessages.value = false;
  isLoadingDirectConversations.value = false;
  isLoadingDirectMessages.value = false;
  isSending.value = false;
  isSendingDirectMessage.value = false;
  messagePage.value = 1;
  hasMoreMessages.value = false;
  channelSearch.value = null;
  inviteDialogOpen.value = false;
  groupSettingsOpen.value = false;
  groupSettingsModel.value = null;
}, {flush: 'sync'});

// 邀请弹窗与频道写弹窗的状态联动清理
watch(inviteSearchQuery, handleInviteSearchInput, {flush: 'sync'});
watch(inviteDialogOpen, open => { if (!open) resetInviteDialog(); }, {flush: 'sync'});
watch(() => activeGroup.value?.id, () => { inviteDialogOpen.value = false; }, {flush: 'sync'});
watch([() => activeGroup.value?.id, realtime.ownerRevision], () => {
  channelWriteRevision++;
  channelWriteBusy.value = false;
  createChannelDialogOpen.value = false;
}, {flush: 'sync'});

// 账号切换后若新身份已登录，在 DOM 刷新后重新拉取新账号的聊天数据
watch(realtime.ownerRevision, () => {
  if (preferenceStore.isLoggedIn) void app.runWithContext(loadChat);
}, {flush: 'post'});

// WebSocket 断线重连恢复后静默补齐会话列表、当前频道消息以及当前私信消息与已读游标
watch(realtime.recoveryRevision, () => {
  void app.runWithContext(() => {
    void loadDirectConversations(false);
    if (activeChannel.value) void loadMessages(activeChannel.value.id);
    const id = directConversationId.value;
    if (id !== null) {
      void loadDirectMessagesForConversation(id, false, false, true);
      void refreshDirectReadStatus(id);
    }
  });
});

// 初次加载完成后响应 URL 中的 ?dm 或 ?conversation 深链参数
watch(
  [() => route.query.dm, () => route.query.conversation, isLoading],
  () => {
    if (!isLoading.value) {
      void app.runWithContext(openDirectMessageFromQuery);
    }
  }
);

// 消费来自全局命令面板的聊天检索请求：校验认证代次后将其路由到当前激活的私信或频道过滤器
watch([commandSearch, activeChannel, directConversationId, isLoading, realtime.ownerRevision], () => {
  const request = commandSearch.value;
  if (!request) return;
  if (request.owner !== commandAuth.revision || commandAuth.isIdentityChanging) {
    commandSearch.value = null;
    return;
  }
  if (isLoading.value || (directConversationId.value === null && !activeChannel.value)) return;
  commandSearch.value = null;
  if (directConversationId.value !== null) {
    standaloneDirectSearchOpen.value = true;
    handleDirectSearch({ q: request.query });
  } else {
    handleSearch({ q: request.query });
  }
}, { immediate: true, flush: 'post' });

// 左侧导航栏分栏状态（私信 / 群组），随当前内容区切换自动同步
const navTab = ref<'direct' | 'groups'>('direct');

watch(
  [isDirectMessageStandalone, () => activeChannel.value?.id ?? null],
  ([dmOpen, channelId]) => {
    if (dmOpen) {
      navTab.value = 'direct';
    } else if (channelId !== null && !dmOpen) {
      navTab.value = 'groups';
    }
  }
);

// 独立私信列表日期分隔胶囊与连续消息气泡分组工具（同作者、同自然日且间隔 <= 5 分钟合并为同一视觉组）
function dmDayKey(value: string): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function shouldShowDmDatePill(index: number): boolean {
  const list = directMessages.value ?? [];
  const msg = list[index];
  if (!msg) return false;
  if (index === 0) return true;
  const prev = list[index - 1];
  return !prev || dmDayKey(msg.created_at) !== dmDayKey(prev.created_at);
}

function formatDmDatePill(value: string): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((today - target) / 86400000);
  if (diffDays === 0) return t('chat.dateToday');
  if (diffDays === 1) return t('chat.dateYesterday');
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function isDmFirstInGroup(index: number): boolean {
  const list = directMessages.value ?? [];
  if (index === 0) return true;
  const curr = list[index];
  const prev = list[index - 1];
  if (!curr || !prev) return true;
  if (curr.author.user_id !== prev.author.user_id) return true;
  const diff = new Date(curr.created_at).getTime() - new Date(prev.created_at).getTime();
  return diff > 5 * 60 * 1000 || dmDayKey(curr.created_at) !== dmDayKey(prev.created_at);
}

function isDmLastInGroup(index: number): boolean {
  const list = directMessages.value ?? [];
  const curr = list[index];
  const next = list[index + 1];
  if (!curr || !next) return true;
  if (curr.author.user_id !== next.author.user_id) return true;
  const diff = new Date(next.created_at).getTime() - new Date(curr.created_at).getTime();
  return diff > 5 * 60 * 1000 || dmDayKey(curr.created_at) !== dmDayKey(next.created_at);
}

// 组件卸载清理：中止全部在途网络与上传任务、移除可见性监听、清理定时器并退订当前频道房间与实时通道
onBeforeUnmount(() => {
  disposed = true;
  commandSearch.value = null;
  channelAttachmentUpload?.abort();
  directAttachmentUpload?.abort();
  for (const request of directMessageRefreshes.values()) request.abort();
  clearMuteRequests();
  document.removeEventListener('visibilitychange', refreshVisibleChannel);
  document.removeEventListener('visibilitychange', scheduleChannelRead);
  document.removeEventListener('visibilitychange', scheduleDirectRead);
  clearTimeout(directReadTimer);
  clearTimeout(channelReadTimer);
  pendingDirectRead = 0;
  inviteDialogOpen.value = false;
  syncChatChannel(realtime.serverReady.value, null);
  unsubscribeRealtime?.();
});
// 追踪新到达的私信 ID 集合，用于为新消息触发入场动效
const directArrivals = useMessageArrivals(() => directMessages.value?.map(m => m.message_id) ?? []);
</script>

<template>
  <div class="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden md:flex-row md:gap-3">
    <!-- 删除私信确认弹窗 -->
    <Dialog :open="directDeleteTarget !== null" @update:open="open => { if (!open && !deletingDirect) closeDirectDelete() }">
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{{ t('chat.actions.deleteMessage') }}</DialogTitle>
          <DialogDescription>{{ t('chat.prompts.deleteDirectMessage') }}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" :disabled="deletingDirect" @click="closeDirectDelete">{{ t('common.cancel') }}</Button>
          <Button variant="destructive" :disabled="deletingDirect" @click="confirmDirectDelete">{{ t('common.delete') }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <!-- 左侧导航栏：私信/群组切换、B22 快捷入口、深链/命令检索提示条及对应列表 -->
    <div
      data-chat-nav-panel="true"
      class="h-full w-full min-w-0 flex-shrink-0 flex-col overflow-hidden bg-card md:w-[330px] md:rounded-[20px]"
      :class="isMobileNavigationOpen ? 'flex' : 'hidden md:flex'"
    >
      <div class="flex h-full min-h-0 flex-col">
        <!-- 顶部私信/群组分栏切换器与 B22 全局搜索/通话历史入口 -->
        <div class="m-2.5 flex shrink-0 items-center gap-1.5">
          <div class="grid min-w-0 flex-1 grid-cols-2 rounded-full bg-secondary p-1">
            <button
              type="button"
              class="flex h-8 items-center justify-center rounded-full text-[13px] transition-all duration-200"
              :class="navTab === 'direct' ? 'bg-card font-semibold text-foreground shadow-xs dark:shadow-none' : 'font-medium text-muted-foreground hover:text-foreground'"
              @click="navTab = 'direct'"
            >
              {{ t('chat.directConversations.title') }}
            </button>
            <button
              type="button"
              class="flex h-8 items-center justify-center rounded-full text-[13px] transition-all duration-200"
              :class="navTab === 'groups' ? 'bg-card font-semibold text-foreground shadow-xs dark:shadow-none' : 'font-medium text-muted-foreground hover:text-foreground'"
              @click="navTab = 'groups'"
            >
              {{ t('nav.main.groups') }}
            </button>
          </div>
          <template v-if="b22DiscoveryEnabled">
            <Button
              type="button"
              variant="ghost"
              size="icon"
              class="h-9 w-9 shrink-0 rounded-full"
              :aria-label="t('b22.search.openAction')"
              @click="b22GlobalSearchOpen = true"
            >
              <Search class="h-4 w-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon"
              class="h-9 w-9 shrink-0 rounded-full"
              :aria-label="t('b22.callHistory.openAction')"
              @click="b22CallHistoryOpen = true"
            >
              <History class="h-4 w-4" />
            </Button>
          </template>
        </div>
        <!-- URL ?conversation 深链查找状态条（加载中 / 失败重试与取消） -->
        <p v-if="directLinkStatus === 'loading'" class="px-3 py-2 text-xs text-muted-foreground" role="status">
          {{ t('common.loading') }}
        </p>
        <div v-else-if="directLinkStatus === 'failed'" class="space-y-2 px-3 py-2">
          <p class="text-xs text-destructive" role="alert">{{ t('chat.feedback.openDirectConversationFailed') }}</p>
          <div class="flex gap-2">
            <Button size="sm" variant="outline" @click="retryDirectLinkLookup">{{ t('common.retry') }}</Button>
            <Button size="sm" variant="ghost" @click="cancelDirectLinkLookup">{{ t('common.cancel') }}</Button>
          </div>
        </div>
        <!-- 命令面板聊天检索待命中提示（尚未打开具体会话或频道时展示） -->
        <div v-if="commandSearch" class="flex items-center justify-between gap-2 px-3 py-2 text-xs text-muted-foreground">
          <p role="status">{{ t('commandPalette.selectConversation') }}</p>
          <Button size="sm" variant="ghost" @click="commandSearch = null">{{ t('common.cancel') }}</Button>
        </div>
        <!-- 私信会话列表面板 -->
        <div v-show="navTab === 'direct'" class="min-h-0 flex-1">
          <ChatDirectConversationList
            class="h-full"
            :conversations="directConversations"
            :active-conversation-id="directConversationId"
            :is-loading="isLoadingDirectConversations"
            :page="directListPage"
            :has-next="hasMoreDirectConversations"
            @change-page="(page: number) => loadDirectConversations(true, page)"
            @select="handleSelectDirectConversation"
            @view-profile="openMemberProfile"
          />
        </div>
        <!-- 群组选择与频道分类树面板 -->
        <div v-show="navTab === 'groups'" class="flex min-h-0 flex-1 flex-col">
          <p v-if="loadingGroupChannels" class="px-3 py-2 text-xs text-muted-foreground" role="status">
            {{ t('common.loading') }}
          </p>
          <div v-else-if="channelLoadFailed" class="flex items-center justify-between gap-2 px-3 py-2">
            <p class="text-xs text-destructive" role="alert">{{ t('chat.feedback.loadChannelsFailed') }}</p>
            <Button size="sm" variant="outline" @click="retryGroupChannels">{{ t('common.retry') }}</Button>
          </div>
          <ChatChannelList
            class="flex-1"
            :categories="channelCategories"
            :active-channel-id="activeChannel?.id"
            :group-name="activeGroup?.name"
            :group-avatar="activeGroup?.avatar"
            :groups="groups"
            :has-more-groups="hasMoreGroups"
            :loading-more-groups="isLoading || loadingMoreGroups"
            :active-group-id="activeGroup?.id"
            :can-manage="canManage"
            :current-user-name="currentUserName"
            @select-group="handleSelectGroup"
            @load-more-groups="loadMoreGroups"
            @select="handleSelectChannel"
            @create-channel="handleCreateChannel"
            @edit-channel="handleEditChannel"
            @delete-channel="handleDeleteChannel"
            @toggle-mute="handleToggleChannelMute"
            :is-mute-pending="isMutePending"
            @invite-members="openInviteDialog"
            @notification-settings="openNotificationSettings"
            @settings="openGroupSettings"
          />
        </div>
      </div>
    </div>

    <!-- 新建 / 编辑群组频道弹窗 -->
    <Dialog :open="createChannelDialogOpen" @update:open="open => { if (!channelWriteBusy) createChannelDialogOpen = open; }">
      <DialogContent
        class="overflow-hidden rounded-xl border-border/60 p-0 sm:max-w-md"
      >
        <DialogHeader
          class="border-b border-border/60 bg-background/60 px-5 py-3 backdrop-blur"
        >
          <DialogTitle class="flex items-center gap-2 text-base">
            <span
              class="flex h-7 w-7 items-center justify-center rounded-md bg-sky-500/10 text-sky-600 dark:text-sky-400"
            >
              <Hash class="h-4 w-4" />
            </span>
            {{ t(editingChannelId === null ? 'chat.dialogs.createChannel.title' : 'chat.actions.editChannel') }}
          </DialogTitle>
          <DialogDescription class="text-xs text-muted-foreground">
            {{
              editingChannelId === null
                ? t('chat.dialogs.createChannel.description', { category: channelCategory || t('chat.defaultCategoryName') })
                : t('chat.dialogs.createChannel.editDescription')
            }}
          </DialogDescription>
        </DialogHeader>

        <form
          class="grid gap-4 px-5 py-4"
          @submit.prevent="submitChannel"
        >
          <div class="grid gap-2">
            <Label
              for="create-channel-name"
              class="text-xs font-medium"
            >
              {{ t('chat.dialogs.createChannel.nameLabel') }}
            </Label>
            <Input
              id="create-channel-name"
              v-model="createChannelName"
              :placeholder="t('chat.prompts.channelName')"
              :disabled="channelWriteBusy"
              autocomplete="off"
              class="h-9 shadow-xs"
            />
            <p v-if="channelNameBytes > 100" class="text-xs text-destructive">
              {{ t('chat.dialogs.createChannel.byteLimit', { max: 100 }) }}
            </p>
          </div>
          <div class="grid gap-2">
            <Label for="chat-channel-category">{{ t('chat.dialogs.createChannel.categoryLabel') }}</Label>
            <Input id="chat-channel-category" v-model="channelCategory" :disabled="channelWriteBusy" />
            <p v-if="channelCategoryBytes > 50" class="text-xs text-destructive">
              {{ t('chat.dialogs.createChannel.byteLimit', { max: 50 }) }}
            </p>
          </div>
          <div class="flex items-center gap-2">
            <Switch id="chat-channel-private" v-model="channelPrivate" :disabled="channelWriteBusy" />
            <Label for="chat-channel-private">{{ t('chat.dialogs.createChannel.privateLabel') }}</Label>
          </div>

          <DialogFooter
            class="-mx-5 -mb-4 mt-1 border-t border-border/60 bg-background/60 px-5 py-3"
          >
            <Button
              type="button"
              variant="outline"
              size="sm"
              class="h-9 rounded-md shadow-xs"
              :disabled="channelWriteBusy"
              @click="createChannelDialogOpen = false"
            >
              {{ t('common.cancel') }}
            </Button>
            <Button
              type="submit"
              size="sm"
              class="h-9 rounded-md shadow-xs"
              :disabled="!canSubmitCreateChannel"
            >
              <Loader2
                v-if="channelWriteBusy"
                class="h-3.5 w-3.5 animate-spin"
              />
              {{
                channelWriteBusy
                  ? t('common.processing')
                  : t(editingChannelId === null ? 'common.create' : 'common.submit')
              }}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>

    <!-- 群组邀请弹窗：左侧搜索并指定成员，右侧配置多人邀请链接参数、附言与生成结果 -->
    <Dialog :open="inviteDialogOpen" @update:open="value => { if (!isCreatingInvite) inviteDialogOpen = value; }">
      <DialogContent
        class="flex max-h-[calc(100dvh-1rem)] flex-col overflow-hidden rounded-xl border-border/60 p-0 sm:max-w-2xl"
      >
        <DialogHeader
          class="border-b border-border/60 bg-background/60 px-5 py-3 backdrop-blur"
        >
          <DialogTitle class="flex items-center gap-2 text-base">
            <span
              class="flex h-7 w-7 items-center justify-center rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
            >
              <UserPlus class="h-4 w-4" />
            </span>
            {{ t('chat.invite.title') }}
          </DialogTitle>
          <DialogDescription class="text-xs text-muted-foreground">
            {{
              t('chat.invite.description', {
                group: activeGroup?.name || t('chat.groupFallbackName')
              })
            }}
          </DialogDescription>
        </DialogHeader>

        <div
          class="grid flex-1 gap-5 overflow-y-auto px-4 py-4 sm:px-5 md:grid-cols-[1.15fr_0.85fr]"
        >
          <div class="grid gap-4">
            <div class="grid gap-2">
              <Label
                for="chat-invite-search"
                class="text-xs font-medium"
              >
                {{ t('chat.invite.searchLabel') }}
              </Label>
              <div class="relative">
                <Search
                  class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                  id="chat-invite-search"
                  v-model="inviteSearchQuery"
                  class="h-9 pl-9 shadow-xs"
                  :placeholder="t('chat.invite.searchPlaceholder')"
                  autocomplete="off"
                  :disabled="isCreatingInvite || inviteResultUnknown"
                />
              </div>
              <p class="text-[11px] text-muted-foreground">
                {{ t('chat.invite.searchHint') }}
              </p>
            </div>

            <div
              v-if="selectedInvitee"
              class="flex items-center justify-between gap-3 rounded-lg border border-border/60 bg-muted/30 p-3"
            >
              <div class="flex min-w-0 items-center gap-3">
                <Avatar class="h-9 w-9 ring-1 ring-border/60">
                  <AvatarImage
                    :src="selectedInvitee.avatarUrl"
                    :alt="selectedInvitee.name"
                  />
                  <AvatarFallback>
                    {{ selectedInvitee.name.slice(0, 2) }}
                  </AvatarFallback>
                </Avatar>
                <div class="min-w-0">
                  <div class="truncate text-sm font-medium">
                    {{ selectedInvitee.name }}
                  </div>
                  <div class="truncate text-xs text-muted-foreground">
                    @{{ selectedInvitee.username }}
                  </div>
                </div>
              </div>
              <Button
                variant="ghost"
                size="sm"
                class="h-8 rounded-md"
                :disabled="isCreatingInvite || inviteResultUnknown"
                @click="selectedInvitee = null"
              >
                {{ t('chat.invite.clearSelection') }}
              </Button>
            </div>

            <ScrollArea
              class="h-64 rounded-lg border border-border/60 bg-card"
            >
              <div class="p-2">
                <div
                  v-if="isSearchingInviteUsers"
                  class="flex items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground"
                >
                  <Loader2 class="h-3.5 w-3.5 animate-spin" />
                  {{ t('chat.invite.searching') }}
                </div>
                <div
                  v-else-if="
                    inviteSearchQuery.trim().length >= 2 &&
                    inviteCandidates.length === 0
                  "
                  class="p-6 text-center text-sm text-muted-foreground"
                >
                  {{ t('chat.invite.noResults') }}
                </div>
                <div
                  v-else-if="inviteSearchQuery.trim().length < 2"
                  class="p-6 text-center text-sm text-muted-foreground"
                >
                  {{ t('chat.invite.emptySearch') }}
                </div>
                <Button
                  v-for="user in inviteCandidates"
                  :key="user.id"
                  variant="ghost"
                  class="h-auto w-full justify-start gap-3 rounded-md p-2 text-left"
                  :disabled="isCreatingInvite || inviteResultUnknown"
                  :class="{
                    'bg-muted': selectedInvitee?.id === user.id
                  }"
                  @click="selectInvitee(user)"
                >
                  <Avatar class="h-9 w-9 ring-1 ring-border/60">
                    <AvatarImage
                      :src="user.avatarUrl"
                      :alt="user.name"
                    />
                    <AvatarFallback>
                      {{ user.name.slice(0, 2) }}
                    </AvatarFallback>
                  </Avatar>
                  <div class="min-w-0 flex-1">
                    <div class="truncate text-sm font-medium">
                      {{ user.name }}
                    </div>
                    <div class="truncate text-xs text-muted-foreground">
                      @{{ user.username }}
                    </div>
                  </div>
                  <span
                    v-if="selectedInvitee?.id === user.id"
                    class="inline-flex items-center rounded-full border border-emerald-200/60 bg-emerald-100/60 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:border-emerald-900/40 dark:bg-emerald-950/40 dark:text-emerald-300"
                  >
                    {{ t('chat.invite.selected') }}
                  </span>
                </Button>
              </div>
            </ScrollArea>
          </div>

          <div class="grid gap-4">
            <section
              class="rounded-lg border border-border/60 bg-card p-4 shadow-none"
            >
              <div class="flex items-center gap-2 text-sm font-medium">
                <span
                  class="flex h-7 w-7 items-center justify-center rounded-md bg-sky-500/10 text-sky-600 dark:text-sky-400"
                >
                  <Link class="h-3.5 w-3.5" />
                </span>
                {{ t('chat.invite.linkTitle') }}
              </div>
              <p class="mt-2 text-xs text-muted-foreground">
                {{ t('chat.invite.linkDescription') }}
              </p>
            </section>

            <div class="grid grid-cols-2 gap-3">
              <div class="grid gap-2">
                <Label
                  for="chat-invite-max-uses"
                  class="text-xs font-medium"
                >
                  {{ t('chat.invite.maxUses') }}
                </Label>
                <Input
                  id="chat-invite-max-uses"
                  v-model.number="inviteMaxUses"
                  type="number"
                  min="1"
                  class="h-9 shadow-xs"
                  :disabled="pendingInvitee !== null || isCreatingInvite || inviteResultUnknown"
                />
              </div>
              <div class="grid gap-2">
                <Label
                  for="chat-invite-expire-hours"
                  class="text-xs font-medium"
                >
                  {{ t('chat.invite.expireHours') }}
                </Label>
                <Input
                  id="chat-invite-expire-hours"
                  v-model.number="inviteExpireHours"
                  type="number"
                  min="1"
                  class="h-9 shadow-xs"
                  :disabled="isCreatingInvite || inviteResultUnknown"
                />
              </div>
            </div>

            <div class="grid gap-2">
              <Label
                for="chat-invite-message"
                class="text-xs font-medium"
              >
                {{ t('chat.invite.messageLabel') }}
              </Label>
              <Textarea
                id="chat-invite-message"
                v-model="inviteMessage"
                class="min-h-24 resize-none shadow-xs"
                :placeholder="t('chat.invite.messagePlaceholder')"
                maxlength="200"
                :disabled="isCreatingInvite || inviteResultUnknown"
              />
            </div>

            <p v-if="inviteResultUnknown" role="alert" class="text-sm text-destructive">
              {{ t('chat.invite.resultUnknown') }}
            </p>
            <section
              v-if="createdInvite"
              class="rounded-lg border border-emerald-200/60 bg-emerald-50/40 p-3 shadow-none dark:border-emerald-900/40 dark:bg-emerald-950/20"
            >
              <div class="text-sm font-medium text-emerald-800 dark:text-emerald-200">
                {{ t('chat.invite.createdTitle') }}
              </div>
              <div
                v-if="inviteUrl(createdInvite)"
                class="mt-2 flex items-center gap-2"
              >
                <Input
                  :model-value="inviteUrl(createdInvite) || ''"
                  readonly
                  class="h-8 text-xs shadow-xs"
                />
                <Button
                  size="icon"
                  variant="outline"
                  class="size-8 shrink-0"
                  :aria-label="t('common.copy')"
                  @click="copyCreatedInvite"
                >
                  <Copy class="h-3.5 w-3.5" />
                </Button>
              </div>
              <p
                v-else
                class="mt-2 text-xs text-emerald-700/80 dark:text-emerald-300/80"
              >
                {{ t('chat.invite.targetedCreated') }}
              </p>
            </section>
          </div>
        </div>

        <DialogFooter
          class="border-t border-border/60 bg-background/60 px-5 py-3"
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            class="h-9 rounded-md shadow-xs"
            :disabled="isCreatingInvite"
            @click="inviteDialogOpen = false"
          >
            {{ t('common.cancel') }}
          </Button>
          <Button
            type="button"
            size="sm"
            class="h-9 rounded-md shadow-xs"
            :disabled="isCreatingInvite || isSearchingInviteUsers || !activeGroup || inviteResultUnknown || pendingInvitee === undefined"
            @click="submitInvite"
          >
            <Loader2
              v-if="isCreatingInvite"
              class="h-3.5 w-3.5 animate-spin"
            />
            {{
              isCreatingInvite
                ? t('common.processing')
                : pendingInvitee !== null
                  ? t('chat.invite.sendInvite')
                  : t('chat.invite.createLink')
            }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <!-- 群组通知设置弹窗：逐频道切换静音状态 -->
    <Dialog v-model:open="notificationSettingsOpen">
      <DialogContent
        class="flex max-h-[calc(100dvh-1rem)] flex-col overflow-hidden rounded-xl border-border/60 p-0 sm:max-w-lg"
      >
        <DialogHeader
          class="border-b border-border/60 bg-background/60 px-5 py-3 backdrop-blur"
        >
          <DialogTitle class="flex items-center gap-2 text-base">
            <span
              class="flex h-7 w-7 items-center justify-center rounded-md bg-amber-500/10 text-amber-600 dark:text-amber-400"
            >
              <Bell class="h-4 w-4" />
            </span>
            {{ t('chat.notifications.groupTitle') }}
          </DialogTitle>
          <DialogDescription class="text-xs text-muted-foreground">
            {{
              t('chat.notifications.groupDescription', {
                group: activeGroup?.name || t('chat.groupFallbackName')
              })
            }}
          </DialogDescription>
        </DialogHeader>

        <ScrollArea class="max-h-[56vh] flex-1 px-5 py-4">
          <div class="grid gap-2 pr-2">
            <div
              v-if="chatChannels.length === 0"
              class="flex flex-col items-center gap-3 rounded-lg border border-dashed border-border/60 bg-muted/20 p-8 text-center text-sm text-muted-foreground"
            >
              <span
                class="flex h-12 w-12 items-center justify-center rounded-full bg-muted/60 ring-1 ring-border/60"
              >
                <BellOff class="h-5 w-5" />
              </span>
              {{ t('chat.notifications.noChannels') }}
            </div>
            <div
              v-for="channel in chatChannels"
              :key="channel.id"
              class="flex items-center justify-between gap-4 rounded-lg border border-border/60 bg-card p-3 shadow-none"
            >
              <div class="min-w-0">
                <div class="flex items-center gap-2">
                  <span
                    :class="[
                      'flex h-7 w-7 items-center justify-center rounded-md',
                      channel.isMuted
                        ? 'bg-muted/60 text-muted-foreground'
                        : 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                    ]"
                  >
                    <component
                      :is="channel.isMuted ? BellOff : Bell"
                      class="h-3.5 w-3.5"
                    />
                  </span>
                  <span class="truncate text-sm font-medium">
                    # {{ channel.name }}
                  </span>
                </div>
                <p class="mt-1 text-[11px] text-muted-foreground">
                  {{
                    channel.isMuted
                      ? t('chat.notifications.channelMuted')
                      : t('chat.notifications.channelUnmuted')
                  }}
                </p>
              </div>
              <Switch
                :model-value="!!channel.isMuted"
                :disabled="isMutePending(channel.id)"
                @update:model-value="
                  () => handleToggleChannelMute(channel.id)
                "
              />
            </div>
          </div>
        </ScrollArea>
      </DialogContent>
    </Dialog>

    <!-- 群组资料与管理弹窗 -->
    <GroupManageModal
      v-if="groupSettingsModel"
      v-model:open="groupSettingsOpen"
      :group="groupSettingsModel"
      @updated="handleGroupSettingsUpdated"
      @deleted="handleGroupDeleted"
    />

    <!-- B22 聊天发现弹窗组：全局消息搜索、通话历史与频道消息串 -->
    <template v-if="b22DiscoveryEnabled">
      <ChatGlobalSearchDialog
        v-model:open="b22GlobalSearchOpen"
        @select-hit="handleSelectGlobalSearchHit"
      />
      <CallHistoryDialog
        v-model:open="b22CallHistoryOpen"
        @select-conversation="handleSelectCallConversation"
      />
      <ChatThreadDialog
        :open="b22ThreadRootMessageId !== null"
        :channel-id="activeChannel?.id ?? null"
        :root-message-id="b22ThreadRootMessageId"
        :can-send="canSendActiveChannel"
        @update:open="(open) => { if (!open) b22ThreadRootMessageId = null }"
        @replied="handleThreadReplied"
      />
    </template>

    <!-- B23 AI 频道摘要弹窗 -->
    <AiChannelDigestDialog
      v-if="b23AiReadingEnabled"
      v-model:open="b23ChannelDigestOpen"
      :channel-id="activeChannel?.id ?? null"
      :channel-name="activeChannel?.name"
    />

    <!-- 右侧主内容面板：根据加载/错误/空态展示对应占位或独立私信视图 / 群组 ChatRoom -->
    <div
      data-chat-content-panel="true"
      class="h-full min-h-0 flex-1 min-w-0 overflow-hidden bg-card md:rounded-[20px]"
      :class="isMobileNavigationOpen ? 'hidden md:block' : 'block'"
    >
      <MotionMessageSkeleton v-if="isLoading && !activeChannel" />
      <div
        v-else-if="errorMessage"
        class="flex h-full items-center justify-center p-6"
      >
        <div
          class="flex max-w-md flex-col items-center gap-3 rounded-[20px] bg-rose-500/8 p-8 text-center"
        >
          <span
            class="flex h-12 w-12 items-center justify-center rounded-full bg-rose-500/12 text-rose-600 dark:text-rose-400"
          >
            <AlertTriangle class="h-5 w-5" />
          </span>
          <p class="text-sm text-rose-700 dark:text-rose-200">
            {{ errorMessage }}
          </p>
          <Button
            variant="secondary"
            size="sm"
            class="h-8 rounded-full"
            @click="loadChat"
          >
            {{ t('common.refresh') }}
          </Button>
        </div>
      </div>
      <div
        v-else-if="!activeGroup && !isDirectMessageStandalone"
        class="flex h-full items-center justify-center p-6"
      >
        <div
          class="flex max-w-md flex-col items-center gap-3 rounded-[20px] bg-secondary/45 p-8 text-center text-sm text-muted-foreground"
        >
          <span
            class="flex h-12 w-12 items-center justify-center rounded-full bg-card text-muted-foreground"
          >
            <Inbox class="h-5 w-5" />
          </span>
          {{
            navTab === 'direct' || directConversations.length > 0
              ? t('chat.empty.selectDirectConversation')
              : t('chat.empty.noGroups')
          }}
        </div>
      </div>
      <template v-else>
        <!-- 主视口分支：优先渲染独立私信全屏视图，否则渲染当前群组频道 ChatRoom 或频道空态 -->
        <div
          v-if="isDirectMessageStandalone && directMessageStandaloneTarget"
          class="flex h-full min-h-0 flex-1 flex-col overflow-hidden"
        >
          <!-- 独立私信顶栏：返回导航、对方资料入口、消息检索与语音/视频通话按钮 -->
          <div class="flex items-center gap-3 bg-[var(--glass-bg)] px-4 py-3 backdrop-blur-md">
            <Button
              variant="ghost"
              size="icon"
              class="h-9 w-9 rounded-full"
              @click="closeDirectMessageStandalone"
            >
              <ArrowLeft class="h-4 w-4" />
              <span class="sr-only">{{ t('chat.backToChannels') }}</span>
            </Button>

            <Button
              type="button"
              variant="ghost"
              size="icon"
              class="h-10 w-10 shrink-0 rounded-full p-0"
              @click="
                openMemberProfile(directMessageStandaloneTarget.id)
              "
            >
              <UserAvatar
                :src="directMessageStandaloneTarget.avatar"
                :name="directMessageStandaloneTarget.nickname"
                :username="directMessageStandaloneTarget.username"
                :seed="directMessageStandaloneTarget.id"
                size="md"
              />
            </Button>

            <div class="min-w-0 flex-1">
              <div class="truncate text-base font-semibold leading-6">
                {{ directMessageStandaloneTarget.nickname }}
              </div>
              <div class="truncate text-sm text-muted-foreground">
                @{{ directMessageStandaloneTarget.username }}
              </div>
            </div>

            <span
              class="inline-flex items-center gap-1 rounded-full border border-sky-200/60 bg-sky-100/60 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:border-sky-900/40 dark:bg-sky-950/40 dark:text-sky-300"
            >
              {{ t('chat.directMessage.title') }}
            </span>
            <Button type="button" variant="ghost" size="icon" :aria-label="t('chat.actions.searchMessages')"
              :aria-expanded="standaloneDirectSearchOpen" @click="toggleStandaloneDirectSearch">
              <Search class="h-4 w-4" />
            </Button>
            <Button type="button" variant="ghost" size="icon" :aria-label="t('chat.actions.startVoiceCall')"
              @click="startChatCall(directMessageStandaloneTarget,'voice')"><Phone class="h-4 w-4" /></Button>
            <Button type="button" variant="ghost" size="icon" :aria-label="t('chat.actions.startVideoCall')"
              @click="startChatCall(directMessageStandaloneTarget,'video')"><Video class="h-4 w-4" /></Button>
          </div>

          <!-- 独立私信内嵌检索过滤条 -->
          <ChatSearchFilters v-if="standaloneDirectSearchOpen" :initial-keyword="directSearch?.q" :senders="[
            { id: currentUserId, label: currentUserName },
            { id: directMessageStandaloneTarget.id, label: directMessageStandaloneTarget.nickname },
          ]" @search="handleDirectSearch" />

          <!-- 独立私信消息列表滚动区：支持加载更早消息、日期胶囊、连续消息分组及对方已读标记 -->
          <div class="relative min-h-0 flex-1">
            <ScrollArea class="h-full">
              <div class="min-h-full px-4 py-4">
                <Button v-if="hasOlderDirectMessages && !isLoadingDirectMessages" variant="outline" size="sm" class="mb-3" :disabled="loadingOlderDirectMessages" @click="loadOlderDirectMessages">
                  {{ t('chat.directMessage.loadOlder') }}
                </Button>
                <MotionSkeletonSwap>
                <MotionMessageSkeleton v-if="isLoadingDirectMessages && !directMessages?.length" />

                <div
                  v-else-if="!directMessages?.length"
                  class="flex min-h-[40vh] flex-col items-center justify-center text-center text-muted-foreground"
                >
                  <div class="font-medium text-foreground">
                    {{ t(directSearch ? 'chat.messageSearch.empty' : 'chat.directMessage.emptyTitle') }}
                  </div>
                  <div v-if="!directSearch" class="mt-1 text-sm">
                    {{ t('chat.directMessage.emptyDescription') }}
                  </div>
                </div>

                <div v-else data-message-list ref="standaloneDirectList" class="flex flex-col pb-4">
                  <div
                    v-for="(message, index) in directMessages"
                    :key="message.message_id"
                    :data-incoming-direct-message-id="message.author.user_id !== currentUserId ? message.message_id : undefined"
                  >
                    <div
                      v-if="shouldShowDmDatePill(index)"
                      class="my-3 flex justify-center"
                    >
                      <span class="rounded-full bg-[var(--hover)] px-3 py-1 text-[11px] font-semibold text-muted-foreground">
                        {{ formatDmDatePill(message.created_at) }}
                      </span>
                    </div>
                    <ChatMessage
                      :message="mapV2DirectMessage(message)"
                      :animate="!directSearch && directArrivals.has(message.message_id)"
                      :is-own="message.author.user_id === currentUserId"
                      :allow-edit="false"
                      :hide-reply="directSearch !== null"
                      :allow-delete="canDeleteDirectMessage(message)"
                      show-avatar
                      :is-first-in-group="isDmFirstInGroup(index)"
                      :is-last-in-group="isDmLastInGroup(index)"
                      @reply="standaloneDirectReplyId = $event.id"
                      @react="handleDirectReaction"
                      @delete="requestDirectDelete(message)"
                      @view-profile="openMemberProfile"
                    />
                    <p v-if="!directSearch && message.message_id === lastSeenOwnDirectMessage" class="px-4 text-right text-xs text-muted-foreground">
                      {{ t('chat.directMessage.read') }}
                    </p>
                  </div>
                </div>
              </MotionSkeletonSwap>
              </div>
            </ScrollArea>
          </div>

          <!-- 对方正在输入动态指示条与底部消息输入器 -->
          <div
            v-if="!directSearch && directTyping.typingCount.value"
            class="flex items-center gap-2 px-4 py-1 text-xs text-muted-foreground"
            role="status"
          >
            <span class="inline-flex items-center gap-0.5" aria-hidden="true">
              <span class="animate-typing-dot size-1.5 rounded-full bg-primary" style="animation-delay: 0ms" />
              <span class="animate-typing-dot size-1.5 rounded-full bg-primary" style="animation-delay: 150ms" />
              <span class="animate-typing-dot size-1.5 rounded-full bg-primary" style="animation-delay: 300ms" />
            </span>
            <span>
              {{ t('chat.directMessage.typing', { user: directMessageStandaloneTarget.nickname }) }}
            </span>
          </div>
          <ChatInput
            v-show="!directSearch"
            :key="directSelectionRevision"
            :placeholder="t('chat.directMessage.placeholder', { user: directMessageStandaloneTarget.nickname })"
            :disabled="isLoadingDirectMessages"
            :reply-to="standaloneDirectReply"
            :send-message="submitStandaloneDirectMessage"
            @typing="directTyping.edit"
            @cancel-reply="standaloneDirectReplyId = null"
          />
        </div>

        <ChatRoom
          v-else-if="activeChannel"
          :channel="activeChannel"
          :mute-pending="isMutePending(activeChannel.id)"
          :messages="messages"
          :members="members"
          :pinned-messages="pinnedMessages"
          :can-manage="canManage"
          :is-loading="isLoadingMessages"
          :message-load-failed="failedMessageLoad !== null"
          :is-sending="isSending"
          :current-user-id="currentUserId"
          :direct-messages="directMessages"
          :channel-search-active="channelSearch !== null"
          :direct-search-active="directSearch !== null"
          :channel-search-keyword="channelSearch?.q"
          :direct-search-keyword="directSearch?.q"
          :current-user-name="currentUserName"
          :channel-typing-count="channelTyping.typingCount.value"
          :direct-typing="directTyping.typingCount.value > 0"
          :last-seen-own-direct-message="lastSeenOwnDirectMessage"
          :is-loading-direct-messages="isLoadingDirectMessages"
          :has-older-direct-messages="hasOlderDirectMessages"
          :loading-older-direct-messages="loadingOlderDirectMessages"
          :channels="chatChannels"
          :show-mobile-navigation-toggle="true"
          :b22-discovery-enabled="b22DiscoveryEnabled"
          :b23-ai-reading-enabled="b23AiReadingEnabled"
          :composer-revision="channelComposerRevision"
          :send-message="handleSendMessage"
          @load-more="handleLoadMore"
          @retry-history="retryChannelHistory"
          @react="handleReact"
          @open-thread="handleOpenMessageThread"
          @open-global-search="b22GlobalSearchOpen = true"
          @open-call-history="b22CallHistoryOpen = true"
          @open-channel-digest="b23ChannelDigestOpen = true"
          @edit="handleEditMessage"
          @delete="handleDeleteMessage"
          @pin="handlePinMessage"
          @toggle-mute="() => handleToggleChannelMute()"
          @search="handleSearch"
          @direct-search="handleDirectSearch"
          @show-navigation="showMobileNavigation"
          @view-profile="openMemberProfile"
          @open-direct-message="handleOpenDirectMessage"
          @open-direct-message-standalone="handleOpenDirectMessageStandalone"
          :send-direct-message="handleSendDirectMessage"
          @react-direct-message="handleDirectReaction"
          @typing-channel="channelTyping.edit"
          @typing-direct="directTyping.edit"
          @direct-visibility="onDirectSheetVisibility"
          @direct-message-visible="markVisibleDirectMessage"
          @start-call="startChatCall"
          @delete-direct-message="requestDirectDelete"
          @load-older-direct-messages="loadOlderDirectMessages"
        />

        <div
          v-else
          class="h-full flex items-center justify-center text-muted-foreground"
        >
          {{ t(loadingGroupChannels ? 'common.loading' : channelLoadFailed
            ? 'chat.feedback.loadChannelsFailed' : 'chat.empty.noChannels') }}
        </div>
      </template>
      <!-- B13 附件上传悬浮进度卡片（支持中断当前上传或失败后关闭重置） -->
      <div
        v-if="b13Upload.isEnabled.value && b13Upload.activeProgress.value && (isSending || isSendingDirectMessage || b13Upload.activeProgress.value.stage === 'failed')"
        class="pointer-events-none fixed bottom-20 right-4 z-40 w-[min(22rem,calc(100vw-2rem))]"
      >
        <B13UploadProgressCard
          class="pointer-events-auto"
          :progress="b13Upload.activeProgress.value"
          :can-cancel="true"
          @cancel="abortActiveChatUpload"
          @retry="b13Upload.resetProgress"
        />
      </div>
    </div>
  </div>
</template>
