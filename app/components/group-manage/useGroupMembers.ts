import { computed, ref, shallowRef } from 'vue';
import { toast } from 'vue-sonner';
import {
  approveGroupMember,
  changeGroupMemberRole,
  listGroupMembers,
  muteGroupMember,
  removeGroupMember,
  transferGroupOwnership,
  unmuteGroupMember
} from '@/services/groups';
import { authQueueFor } from '@/services/auth-request-queue';
import type { Group, GroupMember } from '@/types/groups';

export function useGroupMembers(
  props: Readonly<{ open: boolean; group: Group | null }>,
  refreshGroup: () => Promise<void>
) {
  const { t } = useAppLocale();
  const app = useNuxtApp();
  const auth = authQueueFor(app);
  const members = shallowRef<GroupMember[]>([]);
  const memberPage = ref(0);
  const hasMoreMembers = ref(false);
  let memberRequest: AbortController | undefined;
  const memberSearch = ref('');
  const loadingMembers = ref(false);
  const actionKey = ref<string | null>(null);

  const pendingMembers = computed(() =>
    members.value.filter(member => member.status === 'pending')
  );

  const managedMembers = computed(() => {
    const query = memberSearch.value.trim().toLowerCase();
    const activeMembers = members.value.filter(
      member => member.status !== 'pending'
    );
    if (!query) return activeMembers;
    return activeMembers.filter(
      member =>
        member.nickname.toLowerCase().includes(query) ||
        member.username.toLowerCase().includes(query)
    );
  });

  function clearMembers() {
    memberRequest?.abort();
    memberRequest = undefined;
    members.value = [];
    memberPage.value = 0;
    hasMoreMembers.value = false;
    loadingMembers.value = false;
  }

  async function loadMembers(append = false): Promise<void> {
    const groupId = props.group?.id;
    if (!props.open || !groupId || auth.isIdentityChanging) return;
    if (append && (loadingMembers.value || !hasMoreMembers.value)) return;
    if (!append) clearMembers();
    const request = new AbortController();
    const revision = auth.revision;
    const page = memberPage.value + 1;
    const stillCurrent = () => memberRequest === request && auth.revision === revision &&
      props.open && props.group?.id === groupId;
    memberRequest = request;
    loadingMembers.value = true;
    try {
      const result = await app.runWithContext(() => listGroupMembers(groupId, page, request.signal));
      if (!stillCurrent()) return;
      const byId = new Map(members.value.map(member => [member.id, member]));
      for (const member of result.members) byId.set(member.id, member);
      members.value = [...byId.values()];
      memberPage.value = page;
      hasMoreMembers.value = result.hasNext;
    } catch (error) {
      if (!stillCurrent()) return;
      toast.error(t('groups.manage.feedback.loadMembersFailed'), {
        description:
          error instanceof Error ? error.message : undefined
      });
    } finally {
      if (stillCurrent()) loadingMembers.value = false;
    }
  }

  function updateMemberRole(
    member: GroupMember,
    value: unknown
  ): void {
    const next = String(value);
    if (
      next !== 'admin' &&
      next !== 'moderator' &&
      next !== 'member'
    ) {
      return;
    }
    void runMemberAction(
      `role-${member.userId}`,
      async () => {
        await changeGroupMemberRole(
          props.group?.id ?? 0,
          member.userId,
          next
        );
        toast.success(
          t('groups.manage.feedback.memberUpdated')
        );
      }
    );
  }

  async function runMemberAction(
    key: string,
    action: () => Promise<void>,
    refreshGroupAfter = false
  ): Promise<void> {
    if (!props.group || actionKey.value) return;
    actionKey.value = key;
    try {
      await action();
      await loadMembers();
      if (refreshGroupAfter) {
        await refreshGroup();
      }
    } catch (error) {
      toast.error(t('groups.manage.feedback.memberFailed'), {
        description:
          error instanceof Error ? error.message : undefined
      });
    } finally {
      actionKey.value = null;
    }
  }

  async function approveMember(
    member: GroupMember,
    approved: boolean
  ): Promise<void> {
    await runMemberAction(
      `${approved ? 'approve' : 'reject'}-${member.id}`,
      async () => {
        await approveGroupMember(
          props.group?.id ?? 0,
          member.id,
          approved
        );
        toast.success(
          approved
            ? t('groups.manage.feedback.memberApproved')
            : t('groups.manage.feedback.memberRejected')
        );
      },
      approved
    );
  }

  async function toggleMute(member: GroupMember): Promise<void> {
    await runMemberAction(
      `mute-${member.userId}`,
      async () => {
        if (member.isMuted) {
          await unmuteGroupMember(
            props.group?.id ?? 0,
            member.userId
          );
          toast.success(
            t('groups.member.feedback.unmuted')
          );
        } else {
          await muteGroupMember(
            props.group?.id ?? 0,
            member.userId,
            24,
            t('groups.manage.defaultMuteReason')
          );
          toast.success(t('groups.member.feedback.muted'));
        }
      }
    );
  }

  async function removeMember(
    member: GroupMember
  ): Promise<void> {
    await runMemberAction(
      `remove-${member.userId}`,
      async () => {
        await removeGroupMember(
          props.group?.id ?? 0,
          member.userId
        );
        toast.success(t('groups.member.feedback.removed'));
      },
      true
    );
  }

  async function transferOwnership(
    member: GroupMember
  ): Promise<void> {
    await runMemberAction(
      `transfer-${member.userId}`,
      async () => {
        await transferGroupOwnership(
          props.group?.id ?? 0,
          member.userId
        );
        toast.success(
          t('groups.manage.feedback.ownershipTransferred')
        );
      },
      true
    );
  }

  return {
    memberSearch, loadingMembers, actionKey, pendingMembers, managedMembers,
    hasMoreMembers, loadMembers, approveMember, updateMemberRole, toggleMute,
    transferOwnership, removeMember, clearMembers
  };
}
