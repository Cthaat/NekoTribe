<script setup lang="ts">
import { BookmarkCheck, ExternalLink, RefreshCw } from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import SpringSegmentedControl from '@/components/motion/SpringSegmentedControl.vue';
import UserAvatar from '@/components/UserAvatar.vue';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { listMyGroupBookmarks, setGroupPostBookmarkStatus } from '@/services/groups';
import { authQueueFor } from '@/services/auth-request-queue';
import type { GroupPost } from '@/types/groups';

const { t } = useAppLocale();
const localePath = useLocalePath();
const auth = authQueueFor(useNuxtApp());

const activeTab = ref<'posts' | 'groups'>('posts');
const tabOptions = computed(() => [
  { value: 'posts', label: t('nav.main.tweet') },
  { value: 'groups', label: t('nav.main.groupPosts') }
]);

const groupBookmarks = ref<GroupPost[]>([]);
const groupTotal = ref(0);
const groupPage = ref(1);
const groupHasNext = ref(false);
const groupLoading = ref(false);
const removingIds = ref(new Set<number>());
let abortController: AbortController | null = null;
let loadRevision = 0;

async function loadGroupBookmarks(page = 1): Promise<void> {
  if (auth.isIdentityChanging) return;
  abortController?.abort();
  const controller = new AbortController();
  abortController = controller;
  const rev = ++loadRevision;
  const authRev = auth.revision;
  groupLoading.value = true;
  try {
    const res = await listMyGroupBookmarks(page, 20, controller.signal);
    if (controller.signal.aborted || rev !== loadRevision || auth.revision !== authRev) return;
    groupBookmarks.value = res.posts;
    groupTotal.value = res.total;
    groupPage.value = page;
    groupHasNext.value = res.hasNext;
  } catch {
    if (controller.signal.aborted || rev !== loadRevision || auth.revision !== authRev) return;
    groupBookmarks.value = [];
  } finally {
    if (!controller.signal.aborted && rev === loadRevision) groupLoading.value = false;
  }
}

async function removeGroupBookmark(post: GroupPost): Promise<void> {
  if (!post.groupId || removingIds.value.has(post.id) || auth.isIdentityChanging) return;
  const nextSet = new Set(removingIds.value).add(post.id);
  removingIds.value = nextSet;
  const authRev = auth.revision;
  try {
    await setGroupPostBookmarkStatus(post.groupId, post.id, false);
    if (auth.revision !== authRev) return;
    groupBookmarks.value = groupBookmarks.value.filter(item => item.id !== post.id);
    groupTotal.value = Math.max(0, groupTotal.value - 1);
    toast.success(t('post.feedback.unbookmarked'));
  } catch {
    if (auth.revision === authRev) toast.error(t('post.feedback.bookmarkFailed'));
  } finally {
    const cleaned = new Set(removingIds.value);
    cleaned.delete(post.id);
    removingIds.value = cleaned;
  }
}

function groupPostHref(post: GroupPost): string {
  if (post.groupSlug) {
    return localePath(`/groups/${encodeURIComponent(post.groupSlug)}/posts/${post.id}`);
  }
  return localePath('/groups/posts');
}

watch(activeTab, (tab) => {
  if (tab === 'groups') void loadGroupBookmarks(1);
});

onBeforeUnmount(() => {
  abortController?.abort();
});
</script>

<template>
  <div class="space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <SpringSegmentedControl
        v-model="activeTab"
        :options="tabOptions"
        :aria-label="t('account.tabs.bookmarks')"
      />
      <Button
        v-if="activeTab === 'groups'"
        variant="outline"
        size="sm"
        class="gap-1.5 shadow-none"
        :disabled="groupLoading"
        @click="loadGroupBookmarks(groupPage)"
      >
        <RefreshCw class="size-3.5" :class="{ 'animate-spin': groupLoading }" aria-hidden="true" />
        {{ t('common.refresh') }}
      </Button>
    </div>

    <AccountPostCollection v-if="activeTab === 'posts'" kind="bookmarks" />

    <section v-else class="space-y-3">
      <div v-if="groupLoading" class="space-y-3">
        <Skeleton v-for="i in 3" :key="i" class="h-28 w-full rounded-xl" />
      </div>

      <div
        v-else-if="groupBookmarks.length === 0"
        class="rounded-xl border border-border bg-card px-6 py-12 text-center"
      >
        <BookmarkCheck class="mx-auto mb-2.5 size-6 text-muted-foreground" aria-hidden="true" />
        <p class="text-sm font-medium text-foreground">
          {{ t('account.bookmarks.emptyTitle') }}
        </p>
      </div>

      <div v-else class="overflow-hidden rounded-xl border border-border bg-card divide-y divide-border">
        <article
          v-for="post in groupBookmarks"
          :key="`${post.groupId}:${post.id}`"
          class="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between"
        >
          <div class="min-w-0 flex-1 space-y-2">
            <div class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <UserAvatar
                :src="post.author.avatar"
                :name="post.author.nickname || post.author.username"
                :username="post.author.username"
                :seed="post.author.id"
                size="xs"
              />
              <span class="font-medium text-foreground">{{ post.author.nickname || post.author.username }}</span>
              <span v-if="post.groupName" class="rounded border border-border bg-muted/50 px-1.5 py-0.5 text-[11px] text-foreground">
                {{ post.groupName }}
              </span>
            </div>
            <p class="line-clamp-3 whitespace-pre-wrap text-sm leading-relaxed text-foreground">
              {{ post.content }}
            </p>
          </div>
          <div class="flex shrink-0 items-center gap-2">
            <Button as-child variant="outline" size="sm" class="gap-1.5 shadow-none">
              <NuxtLink :to="groupPostHref(post)">
                <ExternalLink class="size-3.5" aria-hidden="true" />
                {{ t('post.detail.headerTitle') }}
              </NuxtLink>
            </Button>
            <Button
              variant="ghost"
              size="sm"
              class="gap-1.5 text-muted-foreground hover:text-foreground"
              :disabled="removingIds.has(post.id)"
              :aria-label="t('post.actions.removeBookmark')"
              @click="removeGroupBookmark(post)"
            >
              <BookmarkCheck class="size-4" aria-hidden="true" />
              <span class="hidden sm:inline">{{ t('post.actions.removeBookmark') }}</span>
            </Button>
          </div>
        </article>
      </div>

      <div v-if="groupPage > 1 || groupHasNext" class="flex items-center justify-center gap-3 pt-2">
        <Button
          variant="outline"
          size="sm"
          :disabled="groupPage <= 1 || groupLoading"
          @click="loadGroupBookmarks(groupPage - 1)"
        >
          {{ t('common.prev') }}
        </Button>
        <span class="text-xs tabular-nums text-muted-foreground">{{ groupPage }}</span>
        <Button
          variant="outline"
          size="sm"
          :disabled="!groupHasNext || groupLoading"
          @click="loadGroupBookmarks(groupPage + 1)"
        >
          {{ t('common.next') }}
        </Button>
      </div>
    </section>
  </div>
</template>
