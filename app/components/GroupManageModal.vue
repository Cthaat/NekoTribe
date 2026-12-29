<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { Loader2, Save, Users, X } from 'lucide-vue-next';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { toast } from 'vue-sonner';
import GroupAvatarCropDialog from './GroupAvatarCropDialog.vue';
import { isB23AiReadingEnabled } from '@/utils/b23-ai-reading';
import { canUseGroupDrafts } from '@/utils/group-draft-access';
import { deleteGroup, getGroup } from '@/services/groups';
import { authQueueFor } from '@/services/auth-request-queue';
import type { Group, GroupPrivacy } from '@/types/groups';
import { PILL_BASE } from './group-manage/pill';
import { useGroupSettings } from './group-manage/useGroupSettings';
import { useGroupMembers } from './group-manage/useGroupMembers';
import { useGroupInvites } from './group-manage/useGroupInvites';
import GroupSettingsTab from './group-manage/GroupSettingsTab.vue';
import GroupMembersTab from './group-manage/GroupMembersTab.vue';
import GroupInvitesTab from './group-manage/GroupInvitesTab.vue';
import GroupDraftTab from './group-manage/GroupDraftTab.vue';
import GroupKnowledgeDocsTab from './group-manage/GroupKnowledgeDocsTab.vue';
import GroupAuditLogTab from './group-manage/GroupAuditLogTab.vue';
import GroupDangerTab from './group-manage/GroupDangerTab.vue';

const props = defineProps<{
  open: boolean;
  group: Group | null;
}>();

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void;
  (e: 'updated', group: Group): void;
  (e: 'deleted', groupId: number): void;
}>();

const { t, locale } = useAppLocale();
const app = useNuxtApp();
const auth = authQueueFor(app);

const activeTab = ref('settings');
const canOpenAuditLogs = computed(() => props.group?.membershipStatus === 'active' &&
  ['owner', 'admin', 'moderator'].includes(props.group.membershipRole || ''));
watch(canOpenAuditLogs, allowed => {
  if (!allowed && activeTab.value === 'audit') activeTab.value = 'settings';
});
const canOpenGroupDrafts = computed(() => canUseGroupDrafts(props.group));
watch(canOpenGroupDrafts, allowed => {
  if (!allowed && activeTab.value === 'ai') activeTab.value = 'settings';
});
const deleteConfirm = ref('');
const deleting = ref(false);

const canEditSettings = computed(
  () =>
    props.group?.isOwner ||
    props.group?.membershipRole === 'admin'
);
const canModerateMembers = computed(
  () =>
    canEditSettings.value ||
    props.group?.membershipRole === 'moderator'
);
const canTransferOwnership = computed(
  () => props.group?.isOwner === true && props.group.membershipStatus === 'active'
);
const b23AiReadingEnabled = computed(() =>
  isB23AiReadingEnabled(useRuntimeConfig().public)
);
const canOpenKnowledgeDocs = computed(
  () => b23AiReadingEnabled.value && canTransferOwnership.value
);
watch(canOpenKnowledgeDocs, allowed => {
  if (!allowed && activeTab.value === 'knowledge') {
    activeTab.value = 'settings';
  }
});

const activeMemberCount = computed(
  () => props.group?.memberCount ?? 0
);

const privacyPillClassMap: Record<GroupPrivacy, string> = {
  public:
    'border-emerald-200/60 bg-emerald-100/60 text-emerald-700 dark:border-emerald-900/40 dark:bg-emerald-950/40 dark:text-emerald-300',
  private:
    'border-amber-200/60 bg-amber-100/60 text-amber-700 dark:border-amber-900/40 dark:bg-amber-950/40 dark:text-amber-300',
  secret:
    'border-rose-200/60 bg-rose-100/60 text-rose-700 dark:border-rose-900/40 dark:bg-rose-950/40 dark:text-rose-300'
};

function privacyPillClass(privacy: GroupPrivacy): string {
  return `${PILL_BASE} ${privacyPillClassMap[privacy]}`;
}

const settings = useGroupSettings(props, canEditSettings, group => emit('updated', group));
const {
  form, saving, uploadingAvatar, uploadingCover, avatarCropDialogOpen,
  avatarCropSourceUrl, avatarCropFileName, closeAvatarCropDialog,
  handleAvatarCropApply, saveSettings
} = settings;
const members = useGroupMembers(props, refreshGroup);
const { clearMembers, loadMembers, memberSearch } = members;
const invites = useGroupInvites(props, canModerateMembers);
const { clearInvites, loadInvites } = invites;

function resetForm(group: Group): void {
  settings.resetForm(group);
  deleteConfirm.value = '';
  memberSearch.value = '';
  activeTab.value = 'settings';
}

async function refreshGroup(): Promise<void> {
  if (!props.group) return;
  const updated = await getGroup(props.group.id);
  emit('updated', updated);
}

async function reloadManagementData(): Promise<void> {
  await Promise.all([loadMembers(), loadInvites()]);
}

watch(
  () => [props.open, props.group?.id, props.group?.membershipRole, props.group?.membershipStatus] as const,
  async ([isOpen, groupId], previous) => {
    if (!isOpen || !props.group) {
      clearMembers();
      clearInvites();
      return;
    }
    if (previous?.[0] && groupId === previous[1]) {
      await reloadManagementData();
      return;
    }
    resetForm(props.group);
    await reloadManagementData();
  },
  { immediate: true }
);
const stopManagementSessionListener = auth.subscribe(() => {
  clearMembers();
  clearInvites();
});

function formatDate(value: string | null): string {
  if (!value) return t('groups.manage.never');
  return new Date(value).toLocaleString(
    locale.value === 'zh' ? 'zh-CN' : 'en-US',
    {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    }
  );
}

async function deleteCurrentGroup(): Promise<void> {
  if (!props.group || deleteConfirm.value !== props.group.name) {
    toast.error(t('groups.manage.validation.deleteConfirm'));
    return;
  }
  deleting.value = true;
  try {
    await deleteGroup(props.group.id);
    toast.success(t('groups.manage.feedback.deleted'));
    emit('deleted', props.group.id);
    emit('update:open', false);
  } catch (error) {
    toast.error(t('groups.manage.feedback.deleteFailed'), {
      description:
        error instanceof Error ? error.message : undefined
    });
  } finally {
    deleting.value = false;
  }
}

onBeforeUnmount(() => {
  stopManagementSessionListener();
  clearMembers();
  clearInvites();
  closeAvatarCropDialog();
});
</script>

<template>
  <Dialog
    :open="open"
    @update:open="emit('update:open', $event)"
  >
    <DialogContent
      class="flex max-h-[calc(100dvh-1rem)] max-w-5xl flex-col overflow-hidden rounded-xl border-border/60 p-0"
    >
      <template v-if="group">
        <DialogHeader
          class="border-b border-border/60 bg-background/60 px-5 py-4 backdrop-blur"
        >
          <div class="flex items-start justify-between gap-4">
            <div class="flex min-w-0 items-center gap-3">
              <Avatar class="h-12 w-12 ring-1 ring-border">
                <AvatarImage
                  :src="group.avatar"
                  :alt="group.name"
                />
                <AvatarFallback
                  class="bg-primary/10 text-base font-semibold text-primary"
                >
                  {{ group.name.slice(0, 1) }}
                </AvatarFallback>
              </Avatar>
              <div class="min-w-0 grid gap-1">
                <DialogTitle
                  class="truncate text-base font-semibold tracking-tight"
                >
                  {{ t('groups.manage.title', { name: group.name }) }}
                </DialogTitle>
                <p class="truncate text-xs text-muted-foreground">
                  {{ t('groups.manage.description') }}
                </p>
              </div>
            </div>
            <div class="hidden items-center gap-1.5 md:flex">
              <span
                class="inline-flex items-center gap-1 rounded-full border border-border/60 bg-muted/40 px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
              >
                <Users class="h-3 w-3" />
                {{ t('groups.stats.membersCount', { count: activeMemberCount }) }}
              </span>
              <span :class="privacyPillClass(group.privacy)">
                {{ t(`groups.filters.privacy.${group.privacy}`) }}
              </span>
            </div>
          </div>
        </DialogHeader>

        <Tabs
          v-model="activeTab"
          class="flex min-h-0 flex-1 flex-col"
        >
          <div class="overflow-x-auto border-b border-border/60 px-4 pt-4 pb-3 sm:px-5">
            <TabsList
              class="flex w-max min-w-full shadow-xs sm:w-full [&>*]:flex-1"
            >
              <TabsTrigger value="settings" class="text-xs font-medium">
                {{ t('groups.manage.tabs.settings') }}
              </TabsTrigger>
              <TabsTrigger value="members" class="text-xs font-medium">
                {{ t('groups.manage.tabs.members') }}
              </TabsTrigger>
              <TabsTrigger value="invites" class="text-xs font-medium">
                {{ t('groups.manage.tabs.invites') }}
              </TabsTrigger>
              <TabsTrigger v-if="canOpenGroupDrafts" value="ai" class="text-xs font-medium">
                {{ t('aiGroupDraft.title') }}
              </TabsTrigger>
              <TabsTrigger v-if="canOpenKnowledgeDocs" value="knowledge" class="text-xs font-medium">
                {{ t('b23.knowledge.tab') }}
              </TabsTrigger>
              <TabsTrigger v-if="canOpenAuditLogs" value="audit" class="text-xs font-medium">
                {{ t('groups.audit.title') }}
              </TabsTrigger>
              <TabsTrigger value="danger" class="text-xs font-medium">
                {{ t('groups.manage.tabs.danger') }}
              </TabsTrigger>
            </TabsList>
          </div>

          <ScrollArea class="flex-1 min-h-0">
            <div class="px-4 py-4 sm:px-5 sm:py-5">
              <GroupSettingsTab :state="settings" :can-edit-settings="canEditSettings" />
              <GroupMembersTab
                :state="members"
                :format-date="formatDate"
                :can-edit-settings="canEditSettings"
                :can-moderate-members="canModerateMembers"
                :can-transfer-ownership="canTransferOwnership"
              />
              <GroupInvitesTab
                :state="invites"
                :format-date="formatDate"
                :can-moderate-members="canModerateMembers"
              />
              <GroupDraftTab
                v-if="canOpenGroupDrafts"
                :group-id="group.id"
                :active="open && activeTab === 'ai'"
              />
              <GroupKnowledgeDocsTab
                v-if="canOpenKnowledgeDocs"
                :group-id="group.id"
                :active="open && activeTab === 'knowledge'"
              />
              <GroupAuditLogTab
                v-if="canOpenAuditLogs"
                :group-id="group.id"
                :active="open && activeTab === 'audit'"
              />
              <GroupDangerTab
                v-model="deleteConfirm"
                :group="group"
                :deleting="deleting"
                @delete="deleteCurrentGroup"
              />
            </div>
          </ScrollArea>
        </Tabs>

        <DialogFooter
          class="flex flex-col-reverse gap-2 border-t border-border/60 bg-background/60 px-5 py-3 backdrop-blur sm:flex-row sm:justify-end"
        >
          <Button
            variant="outline"
            class="h-9 rounded-md shadow-xs"
            @click="emit('update:open', false)"
          >
            <X class="h-3.5 w-3.5" />
            {{ t('common.close') }}
          </Button>
          <Button
            v-if="activeTab === 'settings'"
            class="h-9 rounded-md shadow-xs"
            :disabled="
              !canEditSettings ||
              saving ||
              uploadingAvatar ||
              uploadingCover
            "
            @click="saveSettings"
          >
            <Loader2
              v-if="saving"
              class="h-3.5 w-3.5 animate-spin"
            />
            <Save v-else class="h-3.5 w-3.5" />
            {{
              saving
                ? t('groups.manage.saving')
                : t('groups.manage.save')
            }}
          </Button>
        </DialogFooter>
      </template>
    </DialogContent>
  </Dialog>

  <GroupAvatarCropDialog
    v-model:open="avatarCropDialogOpen"
    :source-url="avatarCropSourceUrl"
    :file-name="avatarCropFileName"
    :alt="form.name || group?.name || t('groups.manage.fields.avatar')"
    @update:open="
      value => {
        if (!value) closeAvatarCropDialog()
      }
    "
    @apply="handleAvatarCropApply"
  />
</template>
