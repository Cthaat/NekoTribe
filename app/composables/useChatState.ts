import { useMessageArrivals } from '@/composables/useMessageArrivals';
import { computed, ref, watch } from 'vue';
import { useCommandChatSearch } from '@/composables/useCommandChatSearch';
import { authQueueFor } from '@/services/auth-request-queue';
import { isB22ChatDiscoveryEnabled } from '@/utils/b22-chat-discovery';
import { isB23AiReadingEnabled } from '@/utils/b23-ai-reading';
import type { Channel, ChannelCategory } from '@/components/ChatChannelList.vue';
import type { ChatMessageType } from '@/components/ChatMessage.vue';
import type { ChatMember } from '@/components/ChatMemberList.vue';
import { v2UploadMedia } from '@/api/v2';
import type { ChatMessageFilters } from '@/api/v2/chat';
import type { ChatGroupVM } from '@/services/chat';
import { usePreferenceStore } from '@/stores/user';
import { useRealtimeSocket } from '@/composables/useRealtimeSocket';
import { useChatTyping } from '@/composables/useChatTyping';
import { useWebRtcCalls } from '@/composables/useWebRtcCalls';
import { useB13MediaUpload } from '@/composables/useB13MediaUpload';
import type { Group } from '@/types/groups';
import type { V2DirectConversation, V2DirectMessage } from '@/types/v2';
import { isPrivateMediaContent } from '@/utils/private-media';

export type ChatState = ReturnType<typeof useChatState>;

export function useChatState() {
  const { t } = useAppLocale();
  const localePath = useLocalePath();
  const route = useRoute();
  const router = useRouter();
  const preferenceStore = usePreferenceStore();
  const b13Upload = useB13MediaUpload();
  const realtime = useRealtimeSocket();
  const calls = useWebRtcCalls();
  const app = useNuxtApp();
  const commandSearch = useCommandChatSearch();
  const commandAuth = authQueueFor(app);
  const groups = ref<ChatGroupVM[]>([]);
  const groupPage = ref(1);
  const hasMoreGroups = ref(false);
  const loadingMoreGroups = ref(false);
  const activeGroup = ref<ChatGroupVM | null>(null);
  const loadingGroupChannels = ref(false);
  const channelLoadFailed = ref(false);
  const channelCategories = ref<ChannelCategory[]>([]);
  const activeChannel = ref<Channel | null>(null);
  const members = ref<ChatMember[]>([]);
  const messages = ref<ChatMessageType[]>([]);
  const isLoading = ref(true);
  const isLoadingMessages = ref(false);
  const failedMessageLoad = ref<boolean | null>(null);
  const isSending = ref(false);
  const channelComposerRevision = ref(0);
  const errorMessage = ref('');
  const messagePage = ref(1);
  const hasMoreMessages = ref(false);
  const channelSearch = ref<ChatMessageFilters | null>(null);
  const inviteDialogOpen = ref(false);
  const notificationSettingsOpen = ref(false);
  const groupSettingsOpen = ref(false);
  const groupSettingsModel = ref<Group | null>(null);
  const directConversationId = ref<number | null>(null);
  const directMessageTargetId = ref<number | null>(null);
  const directMessageStandaloneTarget = ref<ChatMember | null>(null);
  const directSearch = ref<ChatMessageFilters | null>(null);
  const standaloneDirectSearchOpen = ref(false);
  const standaloneDirectReplyId = ref<number | null>(null);
  const directLinkStatus = ref<'loading' | 'failed' | null>(null);
  const directConversations = ref<V2DirectConversation[]>([]);
  const directListPage = ref(1);
  const hasMoreDirectConversations = ref(false);
  const directMessages = ref<V2DirectMessage[]>([]);
  const directHistoryPage = ref(1);
  const hasOlderDirectMessages = ref(false);
  const loadingOlderDirectMessages = ref(false);
  const isLoadingDirectConversations = ref(false);
  const isLoadingDirectMessages = ref(false);
  const standaloneDirectList = ref<HTMLElement | null>(null);
  const directSheetOpen = ref(false);
  const isSendingDirectMessage = ref(false);
  const isMobileNavigationOpen = ref(true);

  const currentUserId = computed(
    () => preferenceStore.preferences.user.id
  );
  const channelTyping = useChatTyping('channel_id', () => activeChannel.value?.id, () => currentUserId.value, realtime.send);
  const directTyping = useChatTyping('conversation_id', () => directConversationId.value, () => currentUserId.value, realtime.send);
  const currentUserName = computed(
    () =>
      preferenceStore.preferences.user.name ||
      preferenceStore.preferences.user.username ||
      t('chat.currentUser.name')
  );
  const canManage = computed(
    () => activeGroup.value?.canManage ?? false
  );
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
  const pinnedMessages = computed(() =>
    messages.value.filter(message => message.isPinned)
  );
  const membersById = computed(
    () => new Map(members.value.map(member => [member.id, member]))
  );

  function showMobileNavigation(): void {
    isMobileNavigationOpen.value = true;
  }

  function showMobileContent(): void {
    isMobileNavigationOpen.value = false;
  }

  function allChannels(): Channel[] {
    return channelCategories.value.flatMap(
      category => category.channels
    );
  }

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

  watch(
    () => activeChannel.value?.id,
    () => {
      b22ThreadRootMessageId.value = null;
      b23ChannelDigestOpen.value = false;
    }
  );

  const navTab = ref<'direct' | 'groups'>('direct');
  const navTabTransition = ref<'tab-slide-forward' | 'tab-slide-back'>('tab-slide-forward');

  function onNavTabChange(value: string | number) {
    const next = String(value) === 'groups' ? 'groups' : 'direct';
    if (next === navTab.value) return;
    navTabTransition.value = next === 'groups' ? 'tab-slide-forward' : 'tab-slide-back';
    navTab.value = next;
  }

  watch(
    [isDirectMessageStandalone, () => activeChannel.value?.id ?? null],
    ([dmOpen, channelId]) => {
      if (dmOpen) {
        onNavTabChange('direct');
      } else if (channelId !== null && !dmOpen) {
        onNavTabChange('groups');
      }
    }
  );

  function openMemberProfile(userId: number): void {
    if (!Number.isFinite(userId) || userId <= 0) return;
    void navigateTo(localePath(`/user/${userId}/profile`));
  }

  // Mutable request bookkeeping must stay local to this page instance.
  const directSession = { revision: 0, requestedPage: 1 };
  const uploads = {
    files: new WeakMap<File, { id: number; authRevision: number }>(),
    channel: null as AbortController | null,
    direct: null as AbortController | null
  };

  function abortActiveChatUpload(): void {
    uploads.channel?.abort();
    uploads.direct?.abort();
    b13Upload.resetProgress();
  }

  async function uploadAttachments(
    files: File[],
    authRevision: number,
    signal: AbortSignal,
    current: () => boolean
  ): Promise<number[] | null> {
    const mediaIds: number[] = [];
    for (const file of files) {
      if (!current()) return null;
      const uploaded = uploads.files.get(file);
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
      uploads.files.set(file, { id, authRevision });
      mediaIds.push(id);
    }
    return mediaIds;
  }

  const directArrivals = useMessageArrivals(() => directMessages.value?.map(m => m.message_id) ?? []);

  return {
    t, localePath, route, router, preferenceStore, b13Upload, realtime, calls, app, commandSearch,
    commandAuth, groups, groupPage, hasMoreGroups, loadingMoreGroups, activeGroup,
    loadingGroupChannels, channelLoadFailed, channelCategories, activeChannel, members, messages,
    isLoading, isLoadingMessages, failedMessageLoad, isSending, channelComposerRevision,
    errorMessage, messagePage, hasMoreMessages, channelSearch, inviteDialogOpen,
    notificationSettingsOpen, groupSettingsOpen, groupSettingsModel, directConversationId,
    directMessageTargetId, directMessageStandaloneTarget, directSearch,
    standaloneDirectSearchOpen, standaloneDirectReplyId, directLinkStatus, directConversations,
    directListPage, hasMoreDirectConversations, directMessages, directHistoryPage,
    hasOlderDirectMessages, loadingOlderDirectMessages, isLoadingDirectConversations,
    isLoadingDirectMessages, standaloneDirectList, directSheetOpen, isSendingDirectMessage,
    isMobileNavigationOpen, currentUserId, channelTyping, directTyping, currentUserName,
    canManage, canSendActiveChannel, isDirectMessageStandalone, chatChannels, pinnedMessages,
    membersById, showMobileNavigation, showMobileContent, allChannels, b22DiscoveryEnabled,
    b22GlobalSearchOpen, b22CallHistoryOpen, b22ThreadRootMessageId, b23AiReadingEnabled,
    b23ChannelDigestOpen, navTab, navTabTransition, onNavTabChange, openMemberProfile,
    directSession, uploads, abortActiveChatUpload, uploadAttachments, directArrivals
  };
}
