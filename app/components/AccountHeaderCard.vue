<script lang="ts">
export interface UserData {
  id: number;
  name: string;
  title: string;
  location: string;
  email: string;
  avatar: string;
  follow: string;
  bio?: string;
  website?: string;
  verified?: boolean;
  postsCount?: number;
  stats: {
    followersCount: number;
    followingCount: number;
    likesCount: number;
  };
  point: number;
  onlineStatus: 'online' | 'offline' | 'hidden';
  lastSeenAt: string | null;
}
</script>

<script setup lang="ts">
import { computed, useId, useTemplateRef, watch } from 'vue';
import AccountHeaderActions from './AccountHeaderActions.vue';
import AccountHeaderStatsDialog from './AccountHeaderStatsDialog.vue';
import AvatarUploader from '@/components/AvatarUploader.vue';
import { Label } from '@/components/ui/label';
import { Progress } from '@/components/ui/progress';
import {
  Tabs,
  TabsList,
  TabsTrigger
} from '@/components/ui/tabs';
import { BadgeCheck, Link2, MapPin } from 'lucide-vue-next';
import AnimatedNumber from '@/components/motion/AnimatedNumber.vue';
import type { PropType } from 'vue';
import { usePreferenceStore } from '~/stores/user';

const preferenceStore = usePreferenceStore();
const { t, locale } = useAppLocale();

interface TabItem {
  name: string;
  to: string;
}

const props = defineProps({
  user: {
    type: Object as PropType<UserData>,
    required: true
  },
  accountTabs: {
    type: Array as PropType<TabItem[]>,
    required: true
  },
  interactionBlocked: Boolean,
  relationshipBusy: Boolean,
  visibilityActions: Boolean,
  blockedByViewer: Boolean,
  analyticsAvailable: { type: Boolean, default: true },
  socialMode: { type: Boolean, default: false }
});

const emit = defineEmits<{
  (e: 'update:user', user: UserData): void;
  (
    e: 'follow',
    user: UserData,
    action: 'follow' | 'unfollow'
  ): void;
  (e: 'refresh'): void;
  (e: 'visibility', action: 'block' | 'mute' | 'muteDay'): void;
}>();

const handleAvatarUpdate = (
  newAvatarRelativePath: string
) => {
  const updatedUser = { ...props.user };
  updatedUser.avatar = newAvatarRelativePath;
  emit('update:user', updatedUser);
};

const avatarUploaderProps = computed(() => ({
  name: props.user.name,
  avatar: props.user.avatar
}));

const MAX_POSSIBLE_SCORE = 3000;

const normalizedScore = computed(() => {
  const originalScore = props.user.point;
  const minScore = 0;

  let score_0_to_100 =
    ((originalScore - minScore) /
      (MAX_POSSIBLE_SCORE - minScore)) *
    100;

  score_0_to_100 = Math.max(
    0,
    Math.min(score_0_to_100, 100)
  );

  return score_0_to_100;
});

const tabValue = defineModel<string>();
const route = useRoute();

const currentUserId = computed(
  () => preferenceStore.preferences.user.id
);

const isSelfProfile = computed(() => {
  return props.user.id > 0 && props.user.id === currentUserId.value;
});

function formatNumber(value: number): string {
  return new Intl.NumberFormat(
    locale.value === 'en' ? 'en-US' : 'zh-CN'
  ).format(value);
}

function onlineStatusLabel(
  status: UserData['onlineStatus']
): string {
  return status === 'online'
    ? t('chat.status.online')
    : t('chat.status.offline');
}

function onlineStatusClass(
  status: UserData['onlineStatus']
): string {
  return status === 'online'
    ? 'bg-[var(--status-online-fg)]'
    : 'bg-muted-foreground';
}

function normalizePath(path: string): string {
  return path.replace(/\/+$/, '') || '/';
}

function isTabActive(tab: TabItem): boolean {
  return normalizePath(route.path) === normalizePath(tab.to);
}

function syncActiveTabFromRoute(): void {
  const active = props.accountTabs.find(isTabActive);
  if (active) {
    tabValue.value = active.name;
  }
}

function selectTab(tab: TabItem): void {
  tabValue.value = tab.name;
}

function handleTabChange(value: string | number): void {
  const selectedName = String(value);
  const selectedTab = props.accountTabs.find(
    tab => tab.name === selectedName
  );
  if (!selectedTab) return;
  selectTab(selectedTab);
  void navigateTo(selectedTab.to);
}

watch(
  () => [route.path, props.accountTabs] as const,
  syncActiveTabFromRoute,
  { immediate: true }
);

const actionProps = computed(() => ({
  user: props.user,
  statusLabel: onlineStatusLabel(props.user.onlineStatus),
  socialMode: props.socialMode,
  interactionBlocked: props.interactionBlocked,
  relationshipBusy: props.relationshipBusy,
  visibilityActions: props.visibilityActions,
  blockedByViewer: props.blockedByViewer,
  isSelfProfile: isSelfProfile.value
}));
const scoreId = useId();
const stats = useTemplateRef('stats');

// AvatarUploader has multiple roots. Activate its existing guarded click path.
function activateAvatar(event: Event): void {
  if (!(event.currentTarget instanceof HTMLElement)) return;
  event.currentTarget.querySelector('input[type="file"]')?.parentElement?.click();
}
</script>

<template>
  <!-- Quiet Tonal Bento profile card -->
  <section
    :aria-label="user.name || user.title"
    v-if="socialMode"
    class="bento-card overflow-hidden shadow-[var(--card-surface-shadow)]"
  >
    <div class="h-[116px] w-full bg-secondary bg-subtle-grid" />

    <div class="px-4 pb-5">
      <div class="-mt-10 mb-3 flex items-end justify-between gap-3">
        <AccountHeaderActions
          v-bind="actionProps"
          @follow="emit('follow', user, $event)"
          @refresh="emit('refresh')"
          @visibility="emit('visibility', $event)"
        />
      </div>

      <div class="space-y-2.5">
        <div>
          <div class="flex flex-wrap items-center gap-2">
            <h2 class="truncate text-[18px] font-semibold leading-tight tracking-tight text-foreground">
              {{ user.name || user.title }}
            </h2>
            <BadgeCheck v-if="user.verified" class="size-[18px] shrink-0 text-primary" />
            <span
              v-if="user.onlineStatus === 'online'"
              class="status-pill-online inline-flex items-center gap-1.5 px-2.5 py-0.5 text-[11px] font-semibold"
            >
              <span class="size-1.5 rounded-full bg-[var(--status-online-fg)]" />
              {{ onlineStatusLabel(user.onlineStatus) }}
            </span>
          </div>
          <p v-if="user.title" class="mt-0.5 text-[13.5px] text-[var(--ink-tertiary)]">
            @{{ user.title }}
          </p>
        </div>

        <p v-if="user.bio" class="whitespace-pre-wrap text-[15px] leading-[1.6] text-foreground">
          {{ user.bio }}
        </p>

        <div
          v-if="user.location || user.website"
          class="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground"
        >
          <span v-if="user.location" class="inline-flex items-center gap-1">
            <MapPin class="size-3.5" />
            <span>{{ user.location }}</span>
          </span>
          <span v-if="user.website" class="inline-flex items-center gap-1">
            <Link2 class="size-3.5" />
            <span class="max-w-[260px] truncate">{{ user.website }}</span>
          </span>
        </div>

        <div class="flex flex-wrap items-center gap-5 pt-0.5 text-sm">
          <button
            type="button"
            class="inline-flex items-baseline gap-1 hover:underline"
            aria-haspopup="dialog"
            @click="stats?.openStatsDialog('following', $event.currentTarget)"
          >
            <strong class="font-semibold text-foreground">
              <AnimatedNumber :value="user.stats.followingCount" />
            </strong>
            <span class="text-muted-foreground">{{ t('account.header.following') }}</span>
          </button>
          <button
            type="button"
            class="inline-flex items-baseline gap-1 hover:underline"
            aria-haspopup="dialog"
            @click="stats?.openStatsDialog('followers', $event.currentTarget)"
          >
            <strong class="font-semibold text-foreground">
              <AnimatedNumber :value="user.stats.followersCount" />
            </strong>
            <span class="text-muted-foreground">{{ t('account.header.followers') }}</span>
          </button>
        </div>
      </div>
    </div>
  </section>

  <!-- Account management bento card (used by /account/*) -->
  <section
    :aria-label="user.name || user.title"
    v-else
    class="bento-card mobile-scroll-safe p-5 shadow-[var(--card-surface-shadow)] sm:p-6"
  >
    <div class="flex flex-col items-stretch gap-5 sm:flex-row sm:items-start sm:gap-6">
      <div
        class="relative shrink-0 self-start rounded-full"
        role="button"
        tabindex="0"
        :aria-label="t('avatar.crop.title')"
        @click.self="activateAvatar"
        @keydown.enter.self.prevent="activateAvatar"
        @keydown.space.self.prevent="activateAvatar"
      >
        <AvatarUploader
          :user="avatarUploaderProps"
          @update:avatar="handleAvatarUpdate"
        />
        <span
          :title="onlineStatusLabel(user.onlineStatus)"
          class="absolute right-0 bottom-0 size-3 rounded-full ring-2 ring-card"
          :class="onlineStatusClass(user.onlineStatus)"
        />
      </div>

      <div class="w-full min-w-0 flex-1 space-y-4">
          <div class="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <AccountHeaderActions
              v-bind="actionProps"
              @follow="emit('follow', user, $event)"
              @refresh="emit('refresh')"
              @visibility="emit('visibility', $event)"
            />
          </div>

          <div class="border-t border-[var(--divider)]" />

          <div class="flex flex-col items-stretch gap-4 sm:flex-row sm:items-center">
            <div class="grid flex-1 grid-cols-3 gap-2">
              <button
                type="button"
                class="flex flex-col items-center gap-0.5 rounded-lg border border-border/80 bg-background/60 px-2.5 py-2 text-center transition-colors hover:bg-accent hover:text-accent-foreground"
                aria-haspopup="dialog"
                @click="stats?.openStatsDialog('followers', $event.currentTarget)"
              >
                <span class="tabular-nums text-lg font-semibold leading-tight">
                  {{ formatNumber(user.stats.followersCount) }}
                </span>
                <span class="text-xs text-muted-foreground">
                  {{ t('account.header.followers') }}
                </span>
              </button>
              <button
                type="button"
                class="flex flex-col items-center gap-0.5 rounded-lg border border-border/80 bg-background/60 px-2.5 py-2 text-center transition-colors hover:bg-accent hover:text-accent-foreground"
                aria-haspopup="dialog"
                @click="stats?.openStatsDialog('following', $event.currentTarget)"
              >
                <span class="tabular-nums text-lg font-semibold leading-tight">
                  {{ formatNumber(user.stats.followingCount) }}
                </span>
                <span class="text-xs text-muted-foreground">
                  {{ t('account.header.following') }}
                </span>
              </button>
              <button
                v-if="analyticsAvailable"
                type="button"
                class="flex flex-col items-center gap-0.5 rounded-lg border border-border/80 bg-background/60 px-2.5 py-2 text-center transition-colors hover:bg-accent hover:text-accent-foreground"
                aria-haspopup="dialog"
                @click="stats?.openStatsDialog('likes', $event.currentTarget)"
              >
                <span class="tabular-nums text-lg font-semibold leading-tight">
                  {{ formatNumber(user.stats.likesCount) }}
                </span>
                <span class="text-xs text-muted-foreground">
                  {{ t('account.header.likes') }}
                </span>
              </button>
            </div>
            <div class="w-full space-y-1.5 sm:w-1/3">
              <div class="flex items-center justify-between">
                <Label
                  :for="scoreId"
                  class="text-xs font-medium text-muted-foreground"
                >
                  {{ t('account.header.activeScore') }}
                </Label>
                <span class="tabular-nums text-xs font-semibold">
                  {{ formatNumber(user.point) }}
                </span>
              </div>
              <Progress
                :id="scoreId"
                :aria-label="t('account.header.activeScore')"
                :model-value="normalizedScore"
                class="h-1.5 w-full"
              />
            </div>
          </div>
      </div>
    </div>
  </section>
  <Tabs
    v-if="!socialMode && accountTabs.length > 0"
    :model-value="tabValue"
    class="mt-3 w-full min-w-0 max-w-full overflow-x-auto overscroll-x-contain py-1"
    @update:model-value="handleTabChange"
  >
    <TabsList :aria-label="user.name || user.title" variant="underline" class="gap-5">
      <TabsTrigger
        v-for="tab in accountTabs"
        :key="tab.to"
        :value="tab.name"
        class="flex-none rounded-none px-1 py-2.5 text-[13.5px] font-medium"
      >
        {{ tab.name }}
      </TabsTrigger>
    </TabsList>
  </Tabs>

  <AccountHeaderStatsDialog
    ref="stats"
    :user="user"
    :analytics-available="analyticsAvailable"
    :is-self-profile="isSelfProfile"
    :interaction-blocked="interactionBlocked"
  />
</template>

<style scoped>
section :deep(:is(button, a, [role="button"]):focus-visible) {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}

@media (prefers-reduced-motion: reduce) {
  section :deep(*) {
    transition: none !important;
    animation: none !important;
  }
}
</style>
