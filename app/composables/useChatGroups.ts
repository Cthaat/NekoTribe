import { computed, ref, watch } from 'vue';
import { toast } from 'vue-sonner';
import type { Channel } from '@/components/ChatChannelList.vue';
import {
  v2CreateChatChannel, v2DeleteChatChannel, v2ListChatGroups, v2ListChatMembers,
  v2UpdateChatChannel
} from '@/api/v2';
import { getGroup } from '@/services/groups';
import { v2RemoveGroupMember } from '@/api/v2/groups';
import { mapV2ChatGroup, mapV2ChatMember } from '@/services/chat';
import type { ChatGroupVM } from '@/services/chat';
import type { Group } from '@/types/groups';
import type { ChatState } from '@/composables/useChatState';
import type { ChatUnreadReconcile } from '@/composables/useChatUnreadReconcile';
import type { ChatChannelMessages } from '@/composables/useChatChannelMessages';
import type { ChatDirectMessages } from '@/composables/useChatDirectMessages';

export type ChatGroups = ReturnType<typeof useChatGroups>;

export function useChatGroups(
  state: ChatState,
  unread: ChatUnreadReconcile,
  channelActions: ChatChannelMessages,
  directActions: ChatDirectMessages
) {
  const {
    t, realtime, app, groups, groupPage, hasMoreGroups, loadingMoreGroups, activeGroup,
    loadingGroupChannels, channelLoadFailed, channelCategories, activeChannel, members, messages,
    isLoading, errorMessage, channelSearch, notificationSettingsOpen, groupSettingsOpen,
    groupSettingsModel, currentUserId, canManage, showMobileContent, allChannels
  } = state;
  const { captureChatOwner } = unread;
  const { refreshVisibleChannel, loadMessages, refreshChannels } = channelActions;
  const { loadDirectConversations, exitDirectMessageView } = directActions;

  const LAST_CHAT_GROUP_STORAGE_PREFIX =
    'nekotribe.chat.lastGroupId';

  const channelWriteBusy = ref(false);
  let channelWriteRevision = 0;
  const createChannelDialogOpen = ref(false);
  const editingChannelId = ref<number | null>(null);
  const createChannelName = ref('');
  const channelCategory = ref('');
  const channelPrivate = ref(false);
  const channelEncoder = new TextEncoder();
  const channelNameBytes = computed(() => channelEncoder.encode(createChannelName.value.trim()).length);
  const channelCategoryBytes = computed(() => channelEncoder.encode(channelCategory.value.trim()).length);
  const canSubmitCreateChannel = computed(
    () =>
      channelNameBytes.value > 0 && channelNameBytes.value <= 100 &&
      channelCategoryBytes.value <= 50 && !channelWriteBusy.value
  );

  let groupRequest = 0;
  let chatRequest = 0;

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

  function openNotificationSettings(): void {
    notificationSettingsOpen.value = true;
  }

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

  async function handleKickMember(userId: number): Promise<void> {
    const groupId = activeGroup.value?.id;
    if (!groupId || !Number.isFinite(userId) || userId <= 0) return;
    const current = captureChatOwner();
    try {
      await app.runWithContext(() => v2RemoveGroupMember(groupId, userId));
      if (!current()) return;
      members.value = members.value.filter(m => m.id !== userId);
      toast.success(t('chat.actions.kick'));
    } catch {
      if (current()) toast.error(t('common.operationFailed'));
    }
  }

  watch([() => activeGroup.value?.id, realtime.ownerRevision], () => {
    channelWriteRevision++;
    channelWriteBusy.value = false;
    createChannelDialogOpen.value = false;
  }, {flush: 'sync'});

  return {
    channelWriteBusy, createChannelDialogOpen, editingChannelId, createChannelName,
    channelCategory, channelPrivate, channelNameBytes, channelCategoryBytes,
    canSubmitCreateChannel, openNotificationSettings, openGroupSettings,
    handleGroupSettingsUpdated, handleGroupDeleted, retryGroupChannels, loadChat, loadMoreGroups,
    handleSelectChannel, handleSelectGroup, handleCreateChannel, submitChannel, handleEditChannel,
    handleDeleteChannel, handleKickMember
  };
}
