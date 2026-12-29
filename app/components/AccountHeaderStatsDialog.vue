<script setup lang="ts">
import {
  computed,
  onUnmounted,
  ref,
  watch
} from 'vue';
import { authQueueFor } from '@/services/auth-request-queue';
import { useFocusRestore } from '@/composables/useFocusRestore';
import { useNuxtApp } from '#app';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import {
  Avatar,
  AvatarFallback,
  AvatarImage
} from '@/components/ui/avatar';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import { AlertTriangle, Heart, Inbox, Loader2, RefreshCw, UserRound, Users } from 'lucide-vue-next';
import type { UserData } from './AccountHeaderCard.vue';
import { usePreferenceStore } from '~/stores/user';
import {
  v2GetUserAnalytics,
  v2ListUserFollowers,
  v2ListUserFollowing
} from '@/services';
import type {
  PublicUserVM,
  UserAnalyticsVM
} from '@/types/users';

const preferenceStore = usePreferenceStore();
const queue = authQueueFor(useNuxtApp());
const { t, locale } = useAppLocale();
const localePath = useLocalePath();

const PILL_BASE =
  'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium';

const props = defineProps<{
  user: UserData;
  interactionBlocked: boolean;
  analyticsAvailable: boolean;
  isSelfProfile: boolean;
}>();

type StatsDialogType = 'followers' | 'following' | 'likes';

const STATS_PAGE_SIZE = 20;

const statsDialogOpen = ref(false);
const statsFocus = useFocusRestore(statsDialogOpen);
const activeStatsType =
  ref<StatsDialogType>('followers');
const relationshipUsers = ref<PublicUserVM[]>([]);
const relationshipTotal = ref(0);
const relationshipPage = ref(1);
const relationshipHasNext = ref(false);
const relationshipLoading = ref(false);
const relationshipError = ref<string | null>(null);
const likesAnalytics = ref<UserAnalyticsVM | null>(null);
const likesLoading = ref(false);
const likesError = ref<string | null>(null);

const currentUserId = computed(
  () => preferenceStore.preferences.user.id
);

let likesLoad = 0;
function clearLikesAnalytics() {
  likesLoad++;
  likesAnalytics.value = null;
  likesError.value = null;
  likesLoading.value = false;
  if (activeStatsType.value === 'likes') statsDialogOpen.value = false;
}
watch(() => [props.user.id, currentUserId.value, props.interactionBlocked, props.analyticsAvailable], clearLikesAnalytics, { flush: 'sync' });
let likesRevision = queue.revision;
const unsubscribeLikes = queue.subscribe(() => {
  if (queue.revision !== likesRevision || queue.isIdentityChanging) clearLikesAnalytics();
  likesRevision = queue.revision;
});
onUnmounted(() => { likesLoad++; unsubscribeLikes(); });

const statsDialogTitle = computed(() => {
  if (activeStatsType.value === 'followers') {
    return t('account.stats.followersTitle');
  }
  if (activeStatsType.value === 'following') {
    return t('account.stats.followingTitle');
  }
  return t('account.stats.likesTitle');
});

const statsDialogDescription = computed(() => {
  if (activeStatsType.value === 'followers') {
    return t('account.stats.followersDescription');
  }
  if (activeStatsType.value === 'following') {
    return t('account.stats.followingDescription');
  }
  return t('account.stats.likesDescription');
});

const likesStatItems = computed(() => {
  const analytics = likesAnalytics.value;

  return [
    {
      label: t('account.stats.totalLikesReceived'),
      value: formatNumber(
        analytics?.totalLikesReceived ??
          props.user.stats.likesCount
      )
    },
    {
      label: t('account.stats.avgLikesPerPost'),
      value: formatDecimal(analytics?.avgLikesPerPost ?? 0)
    },
    ...(props.isSelfProfile ? [
      { label: t('account.stats.totalLikesGiven'), value: formatNumber(analytics?.totalLikesGiven ?? 0) },
      { label: t('account.stats.totalCommentsMade'), value: formatNumber(analytics?.totalCommentsMade ?? 0) }
    ] : []),
    {
      label: t('account.stats.postsCount'),
      value: formatNumber(analytics?.totalPosts ?? 0)
    },
    {
      label: t('account.stats.engagementScore'),
      value: formatNumber(
        analytics?.engagementScore ?? props.user.point
      )
    }
  ];
});

function formatNumber(value: number): string {
  return new Intl.NumberFormat(
    locale.value === 'en' ? 'en-US' : 'zh-CN'
  ).format(value);
}

function formatDecimal(value: number): string {
  return new Intl.NumberFormat(
    locale.value === 'en' ? 'en-US' : 'zh-CN',
    {
      maximumFractionDigits: 1
    }
  ).format(value);
}

function getUserInitials(user: PublicUserVM): string {
  return (
    user.name ||
    user.username ||
    '?'
  )
    .trim()
    .slice(0, 1)
    .toUpperCase();
}

function getProfilePath(userId: number): string {
  return localePath(`/user/${userId}/profile`);
}

function openUserProfile(userId: number): void {
  if (userId <= 0) return;
  void navigateTo(getProfilePath(userId));
}

async function loadRelationshipUsers(
  reset = true
): Promise<void> {
  if (props.user.id <= 0 || relationshipLoading.value) return;

  relationshipLoading.value = true;
  relationshipError.value = null;

  try {
    const nextPage = reset
      ? 1
      : relationshipPage.value + 1;
    const result =
      activeStatsType.value === 'followers'
        ? await v2ListUserFollowers(props.user.id, {
            page: nextPage,
            pageSize: STATS_PAGE_SIZE
          })
        : await v2ListUserFollowing(props.user.id, {
            page: nextPage,
            pageSize: STATS_PAGE_SIZE
          });

    relationshipUsers.value = reset
      ? result.items
      : [...relationshipUsers.value, ...result.items];
    relationshipTotal.value = result.total;
    relationshipPage.value = result.page;
    relationshipHasNext.value = result.hasNext;
  } catch {
    relationshipError.value = t('account.stats.loadFailed');
  } finally {
    relationshipLoading.value = false;
  }
}

async function loadLikesAnalytics(): Promise<void> {
  const id = props.user.id;
  if (id <= 0 || !props.analyticsAvailable || likesLoading.value || queue.isIdentityChanging) return;
  const load = ++likesLoad;

  likesLoading.value = true;
  likesError.value = null;

  try {
    const analytics = await v2GetUserAnalytics(id);
    if (load === likesLoad) likesAnalytics.value = analytics;
  } catch {
    if (load === likesLoad) likesError.value = t('account.stats.loadFailed');
  } finally {
    if (load === likesLoad) likesLoading.value = false;
  }
}

function openStatsDialog(type: StatsDialogType, trigger: EventTarget | null): void {
  activeStatsType.value = type;
  statsFocus.show(trigger);

  if (type === 'likes') {
    void loadLikesAnalytics();
    return;
  }

  relationshipUsers.value = [];
  relationshipTotal.value = 0;
  relationshipPage.value = 1;
  relationshipHasNext.value = false;
  void loadRelationshipUsers(true);
}

defineExpose({ openStatsDialog });
</script>

<template>
  <Dialog
    modal
    :open="statsDialogOpen"
    @update:open="statsDialogOpen = $event"
  >
    <DialogContent
      @escape-key-down="statsFocus.onEscapeKeyDown"
      @close-auto-focus="statsFocus.onCloseAutoFocus"
      class="account-stats flex max-h-[88vh] max-w-xl flex-col overflow-hidden p-0"
      :aria-busy="activeStatsType === 'likes' ? likesLoading : relationshipLoading"
    >
      <DialogHeader
        class="border-b border-[var(--divider)] px-5 py-3.5"
      >
        <DialogTitle
          class="flex items-center gap-2 text-base font-semibold tracking-tight"
        >
          <span
            class="flex h-7 w-7 items-center justify-center rounded-xl bg-secondary text-foreground"
          >
            <Heart v-if="activeStatsType === 'likes'" class="h-4 w-4" />
            <Users v-else class="h-4 w-4" />
          </span>
          {{ statsDialogTitle }}
        </DialogTitle>
        <DialogDescription class="pl-9 text-xs text-muted-foreground">
          {{ statsDialogDescription }}
        </DialogDescription>
      </DialogHeader>

      <div
        v-if="activeStatsType === 'likes'"
        class="grid gap-3 px-5 py-4"
      >
        <div
          v-if="likesLoading"
          class="grid gap-3 sm:grid-cols-2"
        >
          <Skeleton
            v-for="item in 6"
            :key="item"
            class="h-20 rounded-xl"
          />
        </div>
        <div
          v-else-if="likesError" role="alert"
          class="flex flex-col items-center justify-center gap-2 rounded-xl bg-secondary py-10 text-center"
        >
          <span
            class="flex h-12 w-12 items-center justify-center rounded-full bg-rose-500/10 text-rose-500"
          >
            <AlertTriangle class="h-5 w-5" />
          </span>
          <p class="text-sm font-medium">
            {{ likesError }}
          </p>
          <Button
            variant="outline"
            size="sm"
            class="h-8"
            @click="loadLikesAnalytics"
          >
            <RefreshCw class="h-3.5 w-3.5" />
            {{ t('common.refresh') }}
          </Button>
        </div>
        <div v-else class="grid gap-3 sm:grid-cols-2">
          <div
            v-for="item in likesStatItems"
            :key="item.label"
            class="bento-tile p-3.5"
          >
            <div
              class="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-muted-foreground"
            >
              <Heart class="h-3 w-3" />
              {{ item.label }}
            </div>
            <div class="mt-2 tabular-nums text-2xl font-semibold tracking-tight">
              {{ item.value }}
            </div>
          </div>
        </div>
      </div>

      <div v-else class="flex min-h-0 flex-col gap-3 px-5 py-4">
        <div
          class="bento-tile flex items-center justify-between px-3.5 py-2.5 text-xs"
        >
          <span class="text-muted-foreground">
            {{
              t('account.stats.total', {
                count: formatNumber(relationshipTotal)
              })
            }}
          </span>
          <span
            :class="[
              PILL_BASE,
              'border-0 bg-[var(--primary-soft)] text-primary'
            ]"
          >
            <Users class="h-3 w-3" />
            {{
              activeStatsType === 'followers'
                ? t('account.header.followers')
                : t('account.header.following')
            }}
          </span>
        </div>

        <ScrollArea
          class="min-h-[280px] flex-1 rounded-xl bg-secondary/60"
        >
          <div class="space-y-1 p-2">
            <template
              v-if="relationshipLoading && relationshipUsers.length === 0"
            >
              <div
                v-for="item in 6"
                :key="item"
                class="flex items-center gap-3 rounded-xl p-2"
              >
                <Skeleton class="h-10 w-10 rounded-full" />
                <div class="flex-1 space-y-2">
                  <Skeleton class="h-4 w-32" />
                  <Skeleton class="h-3 w-20" />
                </div>
              </div>
            </template>

            <div
              v-else-if="relationshipError" role="alert"
              class="flex flex-col items-center justify-center gap-2 py-10 text-center"
            >
              <span
                class="flex h-12 w-12 items-center justify-center rounded-full bg-rose-500/10 text-rose-500"
              >
                <AlertTriangle class="h-5 w-5" />
              </span>
              <p class="text-sm font-medium">
                {{ relationshipError }}
              </p>
              <Button
                variant="outline"
                size="sm"
                class="h-8"
                @click="loadRelationshipUsers(true)"
              >
                <RefreshCw class="h-3.5 w-3.5" />
                {{ t('common.refresh') }}
              </Button>
            </div>

            <div
              v-else-if="relationshipUsers.length === 0"
              class="flex flex-col items-center justify-center gap-2 py-10 text-center"
            >
              <span
                class="flex h-12 w-12 items-center justify-center rounded-full bg-secondary text-muted-foreground"
              >
                <Inbox class="h-5 w-5" />
              </span>
              <p class="text-sm font-medium">
                {{
                  activeStatsType === 'followers'
                    ? t('account.stats.emptyFollowers')
                    : t('account.stats.emptyFollowing')
                }}
              </p>
            </div>

            <template v-else>
              <button
                v-for="item in relationshipUsers"
                :key="item.id"
                type="button"
                class="flex w-full items-center gap-3 rounded-xl p-2 text-left transition-colors hover:bg-accent"
                @click="openUserProfile(item.id)"
              >
                <Avatar class="h-10 w-10 shrink-0">
                  <AvatarImage :src="item.avatarUrl" alt="" />
                  <AvatarFallback class="bg-secondary text-xs font-semibold text-foreground">
                    {{ getUserInitials(item) }}
                  </AvatarFallback>
                </Avatar>
                <div class="min-w-0 flex-1">
                  <div class="truncate text-sm font-medium">
                    {{ item.name || item.username }}
                  </div>
                  <div class="truncate text-xs text-muted-foreground">
                    @{{ item.username }}
                  </div>
                </div>
                <span
                  v-if="item.relationship.isFollowing"
                  :class="[
                    PILL_BASE,
                    'border-0 bg-[var(--primary-soft)] text-primary'
                  ]"
                >
                  {{ t('account.stats.followingBadge') }}
                </span>
                <UserRound
                  v-else
                  class="h-4 w-4 shrink-0 text-muted-foreground"
                />
              </button>
            </template>
          </div>
        </ScrollArea>

        <div
          v-if="relationshipHasNext"
          class="flex justify-center"
        >
          <Button
            variant="outline"
            size="sm"
            class="h-8"
            :disabled="relationshipLoading"
            @click="loadRelationshipUsers(false)"
          >
            <Loader2
              v-if="relationshipLoading"
              class="h-3.5 w-3.5 motion-safe:animate-spin"
            />
            {{
              relationshipLoading
                ? t('common.loading')
                : t('common.loadMore')
            }}
          </Button>
        </div>
      </div>
    </DialogContent>
  </Dialog>
</template>

<style scoped>
.account-stats :deep(button:focus-visible) {
  outline: 2px solid var(--ring);
  outline-offset: -2px;
}
</style>
