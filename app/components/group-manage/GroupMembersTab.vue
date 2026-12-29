<script setup lang="ts">
import {
  Check,
  Clock,
  Crown,
  RefreshCw,
  Search,
  UserMinus,
  Users,
  Volume2,
  VolumeX,
  X
} from 'lucide-vue-next';
import { TabsContent } from '@/components/ui/tabs';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { GroupMember, GroupRole } from '@/types/groups';
import type { useGroupMembers } from './useGroupMembers';
import { PILL_BASE } from './pill';

const props = defineProps<{
  state: ReturnType<typeof useGroupMembers>;
  formatDate: (value: string | null) => string;
  canModerateMembers: boolean;
  canEditSettings?: boolean;
  canTransferOwnership: boolean;
}>();
const { t } = useAppLocale();
const {
  memberSearch, loadingMembers, actionKey, pendingMembers, managedMembers,
  hasMoreMembers, loadMembers, approveMember, updateMemberRole, toggleMute,
  transferOwnership, removeMember
} = props.state;

const roleOptions: Array<{
  value: Exclude<GroupRole, 'owner'>;
  labelKey: string;
}> = [
  { value: 'member', labelKey: 'groups.member.roles.member' },
  {
    value: 'moderator',
    labelKey: 'groups.member.roles.moderator'
  },
  { value: 'admin', labelKey: 'groups.member.roles.admin' }
];

function statusPillClass(status: string): string {
  if (status === 'active') {
    return `${PILL_BASE} border-emerald-200/60 bg-emerald-100/60 text-emerald-700 dark:border-emerald-900/40 dark:bg-emerald-950/40 dark:text-emerald-300`;
  }
  if (status === 'pending') {
    return `${PILL_BASE} border-amber-200/60 bg-amber-100/60 text-amber-700 dark:border-amber-900/40 dark:bg-amber-950/40 dark:text-amber-300`;
  }
  if (status === 'muted' || status === 'banned') {
    return `${PILL_BASE} border-rose-200/60 bg-rose-100/60 text-rose-700 dark:border-rose-900/40 dark:bg-rose-950/40 dark:text-rose-300`;
  }
  return `${PILL_BASE} border-border/60 bg-muted/40 text-muted-foreground`;
}

function statusLabel(status: string): string {
  const keys: Record<string, string> = {
    active: 'groups.manage.status.active',
    pending: 'groups.manage.status.pending',
    muted: 'groups.manage.status.muted',
    banned: 'groups.manage.status.banned'
  };
  return t(keys[status] ?? 'groups.manage.status.unknown');
}

function muteActionLabel(member: GroupMember): string {
  return member.isMuted
    ? t('groups.member.actions.unmute')
    : t('groups.member.actions.mute');
}
</script>

<template>
  <TabsContent value="members" class="mt-0 grid gap-5 data-[state=active]:animate-in data-[state=active]:fade-in-0 data-[state=active]:slide-in-from-bottom-1 data-[state=active]:duration-200 motion-reduce:animate-none">
    <section
      v-if="pendingMembers.length > 0"
      class="grid gap-3 rounded-xl border border-amber-500/30 bg-amber-50/40 p-4 dark:bg-amber-950/20"
    >
      <div class="flex items-center gap-2">
        <span
          class="flex h-7 w-7 items-center justify-center rounded-md bg-amber-500/10 text-amber-600 dark:text-amber-400"
        >
          <Clock class="h-4 w-4" />
        </span>
        <h3 class="text-sm font-semibold tracking-tight">
          {{ t('groups.manage.pendingTitle', { count: pendingMembers.length }) }}
        </h3>
      </div>
      <div class="grid gap-2">
        <div
          v-for="member in pendingMembers"
          :key="member.id"
          class="flex flex-col gap-3 rounded-lg border border-border/60 bg-card p-3 shadow-xs sm:flex-row sm:items-center sm:justify-between"
        >
          <div class="flex min-w-0 items-center gap-3">
            <Avatar class="h-9 w-9 ring-1 ring-border">
              <AvatarImage
                :src="member.avatar"
                :alt="member.nickname"
              />
              <AvatarFallback
                class="bg-primary/10 text-xs font-semibold text-primary"
              >
                {{ member.nickname.slice(0, 1) }}
              </AvatarFallback>
            </Avatar>
            <div class="min-w-0">
              <div class="truncate text-sm font-medium">
                {{ member.nickname }}
              </div>
              <div class="truncate text-xs text-muted-foreground">
                @{{ member.username }}
              </div>
            </div>
          </div>
          <div
            class="grid w-full grid-cols-2 gap-2 sm:w-auto sm:flex sm:shrink-0"
          >
            <Button
              variant="outline"
              class="h-8 rounded-md shadow-xs"
              :disabled="
                !canModerateMembers || !!actionKey
              "
              @click="approveMember(member, false)"
            >
              <X class="h-3.5 w-3.5" />
              {{ t('groups.manage.actions.reject') }}
            </Button>
            <Button
              class="h-8 rounded-md shadow-xs"
              :disabled="
                !canModerateMembers || !!actionKey
              "
              @click="approveMember(member, true)"
            >
              <Check class="h-3.5 w-3.5" />
              {{ t('groups.manage.actions.approve') }}
            </Button>
          </div>
        </div>
      </div>
    </section>

    <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
      <div class="relative min-w-0 sm:flex-1">
        <Search
          class="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          v-model="memberSearch"
          class="h-9 pl-9 shadow-xs"
          :placeholder="t('groups.manage.memberSearch')"
        />
      </div>
      <Button
        variant="outline"
        class="h-9 w-full rounded-md shadow-xs sm:w-auto"
        :disabled="loadingMembers"
        @click="loadMembers()"
      >
        <RefreshCw
          :class="[
            'h-3.5 w-3.5',
            { 'animate-spin': loadingMembers }
          ]"
        />
        {{ t('common.refresh') }}
      </Button>
    </div>

    <div class="grid gap-2">
      <div
        v-for="member in managedMembers"
        :key="member.id"
        class="grid gap-3 rounded-lg border border-border/60 bg-card p-3 shadow-xs transition-shadow hover:shadow-sm md:grid-cols-[minmax(0,1fr)_160px_auto]"
      >
        <div class="flex min-w-0 items-center gap-3">
          <Avatar class="h-10 w-10 ring-1 ring-border">
            <AvatarImage
              :src="member.avatar"
              :alt="member.nickname"
            />
            <AvatarFallback
              class="bg-primary/10 text-xs font-semibold text-primary"
            >
              {{ member.nickname.slice(0, 1) }}
            </AvatarFallback>
          </Avatar>
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <span class="truncate text-sm font-medium">
                {{ member.nickname }}
              </span>
              <span :class="statusPillClass(member.status)">
                {{ statusLabel(member.status) }}
              </span>
            </div>
            <div class="truncate text-xs text-muted-foreground">
              @{{ member.username }} ·
              {{ t('groups.member.joinedAt', { date: formatDate(member.joinedAt) }) }}
            </div>
          </div>
        </div>

        <Select
          :model-value="member.role"
          :disabled="
            !canEditSettings ||
            member.role === 'owner' ||
            !!actionKey
          "
          @update:model-value="
            updateMemberRole(member, $event)
          "
        >
          <SelectTrigger class="h-8 shadow-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem
              v-if="member.role === 'owner'"
              value="owner"
              disabled
            >
              {{ t('groups.member.roles.owner') }}
            </SelectItem>
            <template v-else>
              <SelectItem
                v-for="option in roleOptions"
                :key="option.value"
                :value="option.value"
              >
                {{ t(option.labelKey) }}
              </SelectItem>
            </template>
          </SelectContent>
        </Select>

        <div class="flex justify-end gap-1">
          <button
            v-if="member.role !== 'owner'"
            type="button"
            class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground disabled:opacity-50"
            :aria-label="muteActionLabel(member)"
            :title="muteActionLabel(member)"
            :disabled="!canModerateMembers || !!actionKey"
            @click="toggleMute(member)"
          >
            <component
              :is="member.isMuted ? Volume2 : VolumeX"
              class="h-3.5 w-3.5"
            />
          </button>
          <button
            v-if="
              canTransferOwnership &&
              member.role !== 'owner' &&
              member.status === 'active'
            "
            type="button"
            class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-amber-500 transition hover:bg-amber-500/10 hover:text-amber-600 disabled:opacity-50"
            :aria-label="
              t('groups.manage.actions.transferOwnership')
            "
            :title="
              t('groups.manage.actions.transferOwnership')
            "
            :disabled="!!actionKey"
            @click="transferOwnership(member)"
          >
            <Crown class="h-3.5 w-3.5" />
          </button>
          <button
            v-if="member.role !== 'owner'"
            type="button"
            class="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-rose-500 transition hover:bg-rose-500/10 hover:text-rose-600 disabled:opacity-50"
            :aria-label="t('groups.member.actions.remove')"
            :title="t('groups.member.actions.remove')"
            :disabled="!canModerateMembers || !!actionKey"
            @click="removeMember(member)"
          >
            <UserMinus class="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <AppEmptyState
        v-if="!loadingMembers && managedMembers.length === 0"
        compact
        :icon="Users"
        :title="t('groups.manage.emptyMembers')"
      />
      <Button v-if="hasMoreMembers" variant="outline" class="w-full"
        :disabled="loadingMembers || !!actionKey" @click="loadMembers(true)">
        {{ t('common.loadMore') }}
      </Button>
    </div>
  </TabsContent>
</template>
