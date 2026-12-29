import { ref, shallowRef } from 'vue';
import { toast } from 'vue-sonner';
import { useCopyFeedback } from '@/composables/useCopyFeedback';
import { createGroupInviteData, listGroupInvites } from '@/services/groups';
import { authQueueFor } from '@/services/auth-request-queue';
import type { Group } from '@/types/groups';
import type { V2GroupInvite } from '@/types/v2';
import type { ComputedRef } from 'vue';

export function useGroupInvites(
  props: Readonly<{ open: boolean; group: Group | null }>,
  canModerateMembers: ComputedRef<boolean>
) {
  const { t } = useAppLocale();
  const app = useNuxtApp();
  const auth = authQueueFor(app);
  const invites = shallowRef<V2GroupInvite[]>([]);
  const invitePage = ref(1);
  const hasMoreInvites = ref(false);
  const inviteLoadFailed = ref(false);
  let inviteRequest: AbortController | undefined;
  const inviteMaxUses = ref(100);
  const inviteExpireHours = ref(168);
  const loadingInvites = ref(false);
  const creatingInvite = ref(false);

  function clearInvites() {
    inviteRequest?.abort();
    inviteRequest = undefined;
    invites.value = [];
    invitePage.value = 1;
    hasMoreInvites.value = false;
    inviteLoadFailed.value = false;
    loadingInvites.value = false;
  }

  async function loadInvites(page = 1): Promise<void> {
    const groupId = props.group?.id;
    clearInvites();
    if (!props.open || !groupId || props.group?.membershipStatus !== 'active' ||
        !canModerateMembers.value || auth.isIdentityChanging) return;
    const request = new AbortController();
    const revision = auth.revision;
    const current = () => inviteRequest === request && auth.revision === revision &&
      props.open && props.group?.id === groupId;
    inviteRequest = request;
    invitePage.value = page;
    loadingInvites.value = true;
    try {
      const result = await app.runWithContext(() => listGroupInvites(groupId, page, request.signal));
      if (!current()) return;
      if (result.items.some(invite => invite.group?.group_id !== groupId)) throw Error('Invalid invite scope');
      invites.value = result.items;
      hasMoreInvites.value = result.meta?.has_next === true;
    } catch {
      if (current()) inviteLoadFailed.value = true;
    } finally {
      if (current()) loadingInvites.value = false;
    }
  }

  function positiveInteger(
    value: unknown,
    fallback: number
  ): number {
    const next = Number(value);
    if (!Number.isFinite(next)) return fallback;
    return Math.max(Math.trunc(next), 1);
  }

  function inviteUrl(invite: V2GroupInvite): string | null {
    if (!invite.invite_code) return null;
    const path = `/groups/invite/${invite.invite_code}`;
    if (typeof window === 'undefined') return path;
    return new URL(path, window.location.origin).toString();
  }

  const { isCopied: isInviteCopied, markCopied: markInviteCopied } = useCopyFeedback();

  async function copyText(value: string): Promise<boolean> {
    if (typeof navigator === 'undefined' || !navigator.clipboard) {
      return false;
    }
    await navigator.clipboard.writeText(value);
    return true;
  }

  async function createInvite(): Promise<void> {
    if (!props.group || creatingInvite.value) return;
    creatingInvite.value = true;
    try {
      inviteMaxUses.value = positiveInteger(
        inviteMaxUses.value,
        100
      );
      inviteExpireHours.value = positiveInteger(
        inviteExpireHours.value,
        168
      );
      const invite = await createGroupInviteData(
        props.group.id,
        inviteMaxUses.value,
        inviteExpireHours.value
      );
      if (invite.invite_url) {
        const url =
          typeof window === 'undefined'
            ? invite.invite_url
            : new URL(
                invite.invite_url,
                window.location.origin
              ).toString();
        await copyText(url);
      }
      toast.success(t('groups.manage.feedback.inviteCreated'));
      await loadInvites();
    } catch (error) {
      toast.error(t('groups.feedback.inviteFailed'), {
        description:
          error instanceof Error ? error.message : undefined
      });
    } finally {
      creatingInvite.value = false;
    }
  }

  async function copyInvite(invite: V2GroupInvite): Promise<void> {
    if (!invite.is_valid || invite.invitee) return;
    const url = inviteUrl(invite);
    if (!url) return;
    if (await copyText(url)) {
      markInviteCopied(`invite:${invite.invite_id}`);
    }
    toast.success(t('groups.feedback.inviteCopied'));
  }

  return {
    invites, invitePage, hasMoreInvites, inviteLoadFailed, inviteMaxUses,
    inviteExpireHours, loadingInvites, creatingInvite, createInvite, loadInvites,
    copyInvite, isInviteCopied, clearInvites
  };
}
