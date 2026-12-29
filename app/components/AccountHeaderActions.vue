<script setup lang="ts">
import { computed, ref } from 'vue';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import UserAvatar from '@/components/UserAvatar.vue';
import { Mail, MapPin, User, Copy, ExternalLink, MessageCircle, MoreHorizontal, RefreshCw, Settings, Shield } from 'lucide-vue-next';
import type { UserData } from './AccountHeaderCard.vue';
import { toast } from 'vue-sonner';
import { usePreferenceStore } from '~/stores/user';

const preferenceStore = usePreferenceStore();
const { t } = useAppLocale();
const localePath = useLocalePath();

const props = defineProps<{
  user: UserData;
  statusLabel: string;
  socialMode: boolean;
  interactionBlocked: boolean;
  relationshipBusy: boolean;
  visibilityActions: boolean;
  blockedByViewer: boolean;
  isSelfProfile: boolean;
}>();
const emit = defineEmits<{
  follow: [action: 'follow' | 'unfollow'];
  refresh: [];
  visibility: [action: 'block' | 'mute' | 'muteDay'];
}>();

const followHovered = ref(false);
const isFollowing = computed(() => props.user.follow === 'follow');
const showFollowAction = computed(() => {
  return props.user.id > 0 && !props.isSelfProfile && !props.interactionBlocked;
});

function getProfilePath(userId: number): string {
  return localePath(`/user/${userId}/profile`);
}

function openUserProfile(userId: number): void {
  if (userId <= 0) return;
  void navigateTo(getProfilePath(userId));
}

function openPublicProfile(): void {
  openUserProfile(props.user.id);
}

async function copyProfileLink(): Promise<void> {
  if (!import.meta.client || props.user.id <= 0) return;

  try {
    const url = new URL(
      getProfilePath(props.user.id),
      window.location.origin
    ).toString();
    await navigator.clipboard.writeText(url);
    toast.success(t('account.actions.copied'));
  } catch {
    toast.error(t('common.operationFailed'));
  }
}

function refreshProfile(): void {
  emit('refresh');
}

function goToAccountSettings(): void {
  void navigateTo(localePath('account-settings'));
}

function goToAccountSecurity(): void {
  void navigateTo(localePath('account-security'));
}

function openDirectMessage(): void {
  if (props.user.id <= 0 || props.isSelfProfile || props.interactionBlocked || props.relationshipBusy) return;
  void navigateTo(localePath(`/chat?dm=${props.user.id}`));
}

function followUser() {
  if (props.interactionBlocked || props.relationshipBusy) return;
  if (
    props.user.id ===
    preferenceStore.preferences.user.id
  ) {
    toast.error(t('account.header.selfFollowError'));
    return;
  }
  if (isFollowing.value) {
    emit('follow', 'unfollow');
  } else {
    emit('follow', 'follow');
  }
}
</script>

<template>
  <div v-if="socialMode" class="relative inline-flex shrink-0 rounded-full bg-card ring-4 ring-card">
    <UserAvatar
      :src="user.avatar"
      :name="user.name"
      :username="user.title"
      :seed="user.id"
      size="xl"
    />
    <span
      v-if="user.onlineStatus === 'online'"
      :title="statusLabel"
      class="absolute right-1 bottom-1 size-3.5 rounded-full bg-[var(--status-online-fg)] ring-2 ring-card"
    />
  </div>
  <div v-else class="min-w-0 space-y-1.5">
    <div class="flex min-w-0 flex-wrap items-center gap-2">
      <h2 class="min-w-0 truncate text-lg font-semibold tracking-tight">
        {{ user.name }}
      </h2>
      <span
        v-if="user.onlineStatus === 'online'"
        class="status-pill-online inline-flex items-center gap-1.5 px-2.5 py-0.5 text-[11px] font-semibold"
      >
        <span class="size-1.5 rounded-full bg-[var(--status-online-fg)]" />
        {{ statusLabel }}
      </span>
    </div>
    <div
      class="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-[var(--ink-tertiary)]"
    >
      <span
        v-if="user.title"
        class="flex min-w-0 items-center gap-1.5"
      >
        <User class="h-3.5 w-3.5" />
        <span class="min-w-0 truncate">@{{ user.title }}</span>
      </span>
      <span
        v-if="user.location"
        class="flex min-w-0 items-center gap-1.5"
      >
        <MapPin class="h-3.5 w-3.5" />
        <span class="min-w-0 truncate">{{ user.location }}</span>
      </span>
      <span
        v-if="user.email"
        class="flex min-w-0 max-w-full items-center gap-1.5"
      >
        <Mail class="h-3.5 w-3.5 shrink-0" />
        <span class="min-w-0 truncate">{{ user.email }}</span>
      </span>
    </div>
  </div>

  <div
    role="group"
    :aria-label="t('account.header.moreActions')"
    :class="socialMode
      ? 'flex flex-wrap items-center gap-2 pt-12'
      : 'mobile-action-row w-full self-start sm:w-auto sm:flex-nowrap sm:self-auto'"
  >
    <template v-if="socialMode">
      <Button v-if="isSelfProfile" variant="outline" size="sm" as-child>
        <NuxtLink :to="localePath('/account/profile')">
          {{ t('account.profileTabs.editProfile') }}
        </NuxtLink>
      </Button>
      <template v-else-if="showFollowAction">
        <Button
          variant="outline"
          size="icon"
          :title="t('account.actions.directMessage')"
          :aria-label="t('account.actions.directMessage')"
          :disabled="relationshipBusy"
          @click="openDirectMessage"
        >
          <MessageCircle class="size-4" />
        </Button>
        <Button
          v-if="!isFollowing"
          size="sm"
          :disabled="relationshipBusy"
          :aria-pressed="isFollowing"
          @click="followUser"
        >
          {{ t('account.header.follow') }}
        </Button>
        <Button
          v-else
          variant="outline"
          size="sm"
          :class="followHovered ? 'border-destructive/40 bg-destructive/10 text-destructive hover:bg-destructive/15' : ''"
          :disabled="relationshipBusy"
          @focus="followHovered = true"
          @blur="followHovered = false"
          @mouseenter="followHovered = true"
          @mouseleave="followHovered = false"
          :aria-pressed="isFollowing"
          @click="followUser"
        >
          {{ t(followHovered ? 'account.profileTabs.unfollowHover' : 'account.profileTabs.followingLabel') }}
        </Button>
      </template>
    </template>
    <template v-else>
      <Button
        v-if="showFollowAction"
        variant="secondary"
        size="sm"
        class="w-full sm:w-auto"
        :disabled="relationshipBusy"
        @click="openDirectMessage"
      >
        <MessageCircle class="h-4 w-4" />
        {{ t('account.actions.directMessage') }}
      </Button>
      <Button
        v-if="showFollowAction && !isFollowing"
        variant="default"
        size="sm"
        class="w-full sm:w-auto"
        :disabled="relationshipBusy"
        :aria-pressed="isFollowing"
        @click="followUser"
      >
        {{ t('account.header.follow') }}
      </Button>
      <Button
        v-else-if="showFollowAction"
        variant="outline"
        size="sm"
        class="w-full sm:w-auto"
        :disabled="relationshipBusy"
        :aria-pressed="isFollowing"
        @click="followUser"
      >
        {{ t('account.header.unfollow') }}
      </Button>
    </template>

    <DropdownMenu>
      <DropdownMenuTrigger as-child>
        <Button
          variant="outline"
          size="icon"
          :class="socialMode ? 'shrink-0' : 'h-8 w-8 shrink-0'"
          :aria-label="t('account.header.moreActions')"
        >
          <MoreHorizontal class="size-4" />
          <span class="sr-only">
            {{ t('account.header.moreActions') }}
          </span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" :class="socialMode ? 'w-52 rounded-lg p-1' : 'w-52'">
        <DropdownMenuItem v-if="!socialMode" @select="openPublicProfile">
          <ExternalLink class="h-4 w-4" />
          {{ t('account.actions.openPublicProfile') }}
        </DropdownMenuItem>
        <DropdownMenuItem @select="copyProfileLink">
          <Copy class="h-4 w-4" />
          {{ t('account.actions.copyProfileLink') }}
        </DropdownMenuItem>
        <DropdownMenuItem
          v-if="showFollowAction"
          :disabled="relationshipBusy"
          @select="openDirectMessage"
        >
          <MessageCircle class="h-4 w-4" />
          {{ t('account.actions.directMessage') }}
        </DropdownMenuItem>
        <template v-if="visibilityActions">
          <DropdownMenuSeparator />
          <DropdownMenuItem :disabled="relationshipBusy" @select="emit('visibility', 'muteDay')">
            {{ t('visibility.muteDay') }}
          </DropdownMenuItem>
          <DropdownMenuItem :disabled="relationshipBusy" @select="emit('visibility', 'mute')">
            {{ t('visibility.mute') }}
          </DropdownMenuItem>
          <DropdownMenuItem v-if="!blockedByViewer" :disabled="relationshipBusy" @select="emit('visibility', 'block')">
            {{ t('visibility.block') }}
          </DropdownMenuItem>
        </template>
        <DropdownMenuItem @select="refreshProfile">
          <RefreshCw class="h-4 w-4" />
          {{ t('account.actions.refreshProfile') }}
        </DropdownMenuItem>
        <DropdownMenuSeparator v-if="isSelfProfile" />
        <DropdownMenuItem
          v-if="isSelfProfile"
          @select="goToAccountSettings"
        >
          <Settings class="h-4 w-4" />
          {{ t('account.actions.accountSettings') }}
        </DropdownMenuItem>
        <DropdownMenuItem
          v-if="isSelfProfile"
          @select="goToAccountSecurity"
        >
          <Shield class="h-4 w-4" />
          {{ t('account.actions.securitySettings') }}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  </div>
</template>
