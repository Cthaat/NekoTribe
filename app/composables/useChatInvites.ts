import { computed, ref, watch } from 'vue';
import { toast } from 'vue-sonner';
import { v2CreateGroupInvite } from '@/api/v2';
import { v2SearchUsers } from '@/services/users';
import { groupInviteeId, normalizeGroupInviteCode } from '@/utils/group-invite';
import type { V2CreateGroupInviteData } from '@/types/v2';
import type { PublicUserVM } from '@/types/users';
import type { ChatState } from '@/composables/useChatState';
import type { ChatUnreadReconcile } from '@/composables/useChatUnreadReconcile';

export type ChatInvites = ReturnType<typeof useChatInvites>;

export function useChatInvites(state: ChatState, unread: ChatUnreadReconcile) {
  const { t, app, activeGroup, members, inviteDialogOpen, currentUserId } = state;
  const { captureChatOwner } = unread;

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
  const existingMemberIds = computed(
    () => new Set(members.value.map(member => member.id))
  );
  const inviteCandidates = computed(() =>
    inviteUsers.value.filter(
      user =>
        user.id !== currentUserId.value &&
        !existingMemberIds.value.has(user.id)
    )
  );
  let inviteSearchTimer: ReturnType<typeof setTimeout> | null =
    null;
  let inviteSearchRequest: AbortController | undefined;
  let inviteSubmitRequest: AbortController | undefined;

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

  watch(inviteSearchQuery, handleInviteSearchInput, {flush: 'sync'});
  watch(inviteDialogOpen, open => { if (!open) resetInviteDialog(); }, {flush: 'sync'});
  watch(() => activeGroup.value?.id, () => { inviteDialogOpen.value = false; }, {flush: 'sync'});

  return {
    inviteSearchQuery, inviteMessage, inviteMaxUses, inviteExpireHours, selectedInvitee,
    createdInvite, isSearchingInviteUsers, isCreatingInvite, inviteResultUnknown, pendingInvitee,
    inviteCandidates, inviteUrl, copyCreatedInvite, openInviteDialog, selectInvitee, submitInvite
  };
}
