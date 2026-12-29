<script lang="ts" setup>
import { beginRepost } from '@/utils/optimistic-repost';
import { computed, ref } from 'vue';
import type { CreatePostFormVM, PostVM } from '@/services';
import {
  v2BookmarkPost, v2CreatePost, v2CreateRetweet, UnconfirmedPostError, UnconfirmedRetweetError,
  v2DeletePost, v2LikePost, v2UnlikePost, v2UnbookmarkPost, v2UpdatePost
} from '@/services';
import type { V2PostVisibility } from '@/types/v2';
import SpringSegmentedControl from '@/components/motion/SpringSegmentedControl.vue';
import { Textarea } from '@/components/ui/textarea';
import ReadingProgressBar from '@/components/motion/ReadingProgressBar.vue';
import TweetCardSkeleton from '@/components/TweetCardSkeleton.vue';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle
} from '@/components/ui/dialog';
import { AlertTriangle, ArrowLeft, Inbox } from 'lucide-vue-next';
import { toast } from 'vue-sonner';
import TweetDetailBody from '@/components/tweet/TweetDetailBody.vue';
import { useTweetDiscussion } from '@/composables/useTweetDiscussion';

const discussion = useTweetDiscussion();
const {
  t, localePath, preferenceStore, router, expired, currentPostId, tweet, relatedPosts,
  tweetPending, tweetError, relatedTotal, isRetweetModalOpen, selectedTweetForRetweet,
  isSubmittingRetweet, isReplyComposerOpen, selectedTweetForReply, isSubmittingReplyPost,
  replyComposerRef, active, currentPage, loadTweet, loadRelatedPosts
} = discussion;

const editDialogOpen = ref(false);
const editContent = ref('');
const editVisibility = ref<V2PostVisibility>('public');
const editSaving = ref(false);

const canEditTweet = computed(() =>
  Boolean(
    preferenceStore.isLoggedIn &&
    tweet.value &&
    tweet.value.id === currentPostId.value &&
    tweet.value.viewer.canDelete &&
    tweet.value.author.id === preferenceStore.preferences.user.id
  )
);

const editVisibilityOptions = computed(() => [
  { value: 'public', label: t('post.composer.visibility.public') },
  { value: 'followers', label: t('post.composer.visibility.followers') },
  { value: 'private', label: t('post.composer.visibility.private') }
]);

function openEditDialog(): void {
  if (!tweet.value || !canEditTweet.value) return;
  editContent.value = tweet.value.content;
  const vis = tweet.value.visibility;
  editVisibility.value = vis === 'followers' || vis === 'private' ? vis : 'public';
  editDialogOpen.value = true;
}

async function submitPostEdit(): Promise<void> {
  if (!tweet.value || !canEditTweet.value || editSaving.value) return;
  const trimmed = editContent.value.trim();
  if (!trimmed) return;
  const valid = currentPage();
  editSaving.value = true;
  try {
    const updated = await v2UpdatePost(tweet.value.id, {
      content: trimmed,
      visibility: editVisibility.value
    });
    if (!valid()) return;
    tweet.value = updated;
    editDialogOpen.value = false;
    toast.success(t('account.posts.feedback.saved'));
  } catch {
    if (valid()) toast.error(t('account.posts.feedback.saveFailed'));
  } finally {
    editSaving.value = false;
  }
}

function patchTweetItem(
  postId: number,
  updater: (post: PostVM) => PostVM
): void {
  if (tweet.value?.id === postId) {
    tweet.value = updater(tweet.value);
  }

  const replyIndex = relatedPosts.value.findIndex(
    item => item.id === postId
  );
  const reply = relatedPosts.value[replyIndex];
  if (replyIndex >= 0 && reply) {
    relatedPosts.value[replyIndex] = updater(reply);
  }
}

function removeRelatedPost(postId: number): void {
  const originalCount = relatedPosts.value.length;
  relatedPosts.value = relatedPosts.value.filter(
    item => item.id !== postId
  );
  if (relatedPosts.value.length !== originalCount) {
    relatedTotal.value = Math.max(relatedTotal.value - 1, 0);
  }
}

async function handleDeleteTweet(tweetId: number) {
  const valid = currentPage();
  if (!valid()) return;
  try {
    await v2DeletePost(tweetId);
    if (!valid()) return;
    toast.success(t('post.feedback.deleted'));
    if (tweet.value?.id !== tweetId) {
      removeRelatedPost(tweetId);
      return;
    }
    const rootPath = localePath(
      `/tweet/home/${preferenceStore.preferences.user.id}`
    );
    await navigateTo(rootPath);
  } catch (error) {
    if (!valid()) return;
    const message =
      error instanceof Error ? error.message : t('common.unknownError');
    toast.error(t('post.feedback.deleteFailed'), {
      description: message
    });
  }
}

function handleRetweetTweet(tweetItem: PostVM): void {
  if (!active()) return;
  selectedTweetForRetweet.value = tweetItem;
  isRetweetModalOpen.value = true;
}

async function handleSubmitRetweet({
  content,
  originalTweetId
}: {
  content: string;
  originalTweetId: number;
}) {
  const valid = currentPage();
  if (!valid()) return;
  if (isSubmittingRetweet.value) return;
  isSubmittingRetweet.value = true;
  const rollback = beginRepost(originalTweetId, patchTweetItem);
  try {
    await v2CreateRetweet(originalTweetId, {
      content,
      visibility: 'public'
    });
    if (!valid()) return;
    toast.success(t('post.feedback.retweeted'));
    await Promise.all([loadTweet(), loadRelatedPosts(true)]);
  } catch (error) {
    if (!valid()) return;
    rollback();
    const message =
      error instanceof UnconfirmedRetweetError
        ? t('post.feedback.retweetUnconfirmed')
        : error instanceof Error
        ? error.message
        : t('post.feedback.retweetFailed');
    toast.error(message);
  } finally {
    if (valid()) {
      isSubmittingRetweet.value = false;
      isRetweetModalOpen.value = false;
    }
  }
}

async function handleLikeTweet(
  tweetItem: PostVM,
  action: 'like' | 'unlike'
) {
  const valid = currentPage();
  if (!valid()) return;
  try {
    const result =
      action === 'like'
        ? await v2LikePost(tweetItem.id)
        : await v2UnlikePost(tweetItem.id);
    if (!valid()) return;
    patchTweetItem(tweetItem.id, current => ({
      ...current,
      viewer: {
        ...current.viewer,
        hasLiked: result.isLiked
      },
      counts: {
        ...current.counts,
        likes: result.likesCount
      }
    }));
  } catch {
    if (valid()) toast.error(t('common.operationFailed'));
  }
}

async function handleBookmarkTweet(
  tweetItem: PostVM,
  action: 'mark' | 'unmark', settle?: (saved?: boolean) => void
) {
  const valid = currentPage();
  if (!valid()) return settle?.();
  try {
    const result =
      action === 'mark'
        ? await v2BookmarkPost(tweetItem.id)
        : await v2UnbookmarkPost(tweetItem.id);
    if (!valid()) return settle?.();
    patchTweetItem(tweetItem.id, current => ({
      ...current,
      viewer: {
        ...current.viewer,
        hasBookmarked: result.isBookmarked
      }
    }));
    settle?.(result.isBookmarked);
  } catch {
    settle?.();
    if (valid()) toast.error(t('common.operationFailed'));
  }
}

function onB21BookmarkChanged(payload: { postId: number; isBookmarked?: boolean }): void {
  if (!active() || typeof payload.isBookmarked !== 'boolean') return;
  const bookmarked = payload.isBookmarked;
  patchTweetItem(payload.postId, current => ({
    ...current,
    viewer: {
      ...current.viewer,
      hasBookmarked: bookmarked
    }
  }));
}

async function handleSubmitPostReply(
  submitForm: CreatePostFormVM
): Promise<void> {
  const valid = currentPage();
  const target = selectedTweetForReply.value;
  if (!valid() || !target || isSubmittingReplyPost.value) return;

  isSubmittingReplyPost.value = true;
  try {
    await v2CreatePost({
      ...submitForm,
      replyToPostId: target.id,
      repostOfPostId: null,
      quotedPostId: null
    });
    if (!valid()) return;
    toast.success(t('post.feedback.replied'));
    replyComposerRef.value?.reset();
    isReplyComposerOpen.value = false;
    selectedTweetForReply.value = null;
    await Promise.all([loadTweet(), loadRelatedPosts(true)]);
  } catch (error) {
    if (!valid()) return;
    if (error instanceof UnconfirmedPostError) {
      toast.error(t('post.feedback.postUnconfirmed'));
    } else {
      toast.error(t('post.feedback.replyFailed'), {
        description: error instanceof Error ? error.message : undefined
      });
    }
  } finally {
    if (valid()) isSubmittingReplyPost.value = false;
  }
}
</script>

<template>
  <div class="mx-auto w-full max-w-3xl min-w-0 px-3 py-4 pb-12 sm:px-6 sm:py-5">
    <ReadingProgressBar v-if="tweet" />
    <header class="mb-3 flex items-center gap-2">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        class="size-8 shrink-0"
        :aria-label="t('post.detail.headerTitle')"
        @click="router.back()"
      >
        <ArrowLeft class="size-4" />
      </Button>
      <h1 class="truncate text-lg font-semibold tracking-tight text-foreground">
        {{ t('post.detail.headerTitle') }}
      </h1>
    </header>

    <p v-if="expired" role="status" class="py-6 text-sm text-muted-foreground">
      {{ t('visibility.sessionChanged') }}
    </p>
    <div v-else-if="tweetPending" class="pt-2">
      <TweetCardSkeleton />
    </div>

    <div
      v-else-if="tweetError"
      class="py-4"
    >
      <div
        class="flex flex-col items-center justify-center gap-3 rounded-xl border border-border bg-card py-12 text-center shadow-xs"
      >
        <span
          class="flex h-12 w-12 items-center justify-center rounded-full bg-rose-500/10"
        >
          <AlertTriangle class="h-5 w-5 text-rose-500" />
        </span>
        <div class="grid gap-1">
          <p class="text-sm font-medium">
            {{ t('post.feed.loadFailed') }}
          </p>
          <p class="text-xs text-muted-foreground">
            {{ tweetError }}
          </p>
        </div>
        <Button variant="outline" size="sm" @click="loadTweet">{{ t('common.retry') }}</Button>
      </div>
    </div>

    <TweetDetailBody
      v-else-if="tweet"
      :discussion="discussion"
      :can-edit-tweet="canEditTweet"
      :handle-delete-tweet="handleDeleteTweet"
      :handle-retweet-tweet="handleRetweetTweet"
      :handle-submit-retweet="handleSubmitRetweet"
      :handle-like-tweet="handleLikeTweet"
      :handle-bookmark-tweet="handleBookmarkTweet"
      :on-b21-bookmark-changed="onB21BookmarkChanged"
      :handle-submit-post-reply="handleSubmitPostReply"
      @edit="openEditDialog"
    >
      <Dialog
        :open="editDialogOpen"
        @update:open="open => { if (!open && !editSaving) editDialogOpen = false; }"
      >
        <DialogContent class="rounded-xl border border-border/80 bg-card sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{{ t('post.actions.edit') }}</DialogTitle>
            <DialogDescription>{{ t('account.posts.detailDescription') }}</DialogDescription>
          </DialogHeader>
          <div class="space-y-4">
            <Textarea
              v-model="editContent"
              rows="5"
              maxlength="4000"
              class="resize-y shadow-none"
            />
            <div class="flex flex-wrap items-center justify-between gap-2">
              <SpringSegmentedControl
                v-model="editVisibility"
                :options="editVisibilityOptions"
                :aria-label="t('post.actions.edit')"
              />
              <div class="flex items-center gap-2">
                <Button variant="outline" size="sm" :disabled="editSaving" @click="editDialogOpen = false">
                  {{ t('common.cancel') }}
                </Button>
                <Button size="sm" :disabled="editSaving || !editContent.trim()" @click="submitPostEdit">
                  {{ t('account.posts.save') }}
                </Button>
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </TweetDetailBody>

    <div
      v-else
      class="py-4"
    >
      <div
        class="flex flex-col items-center justify-center gap-2 rounded-xl border border-border bg-card py-12 text-center shadow-xs"
      >
        <span
          class="flex h-12 w-12 items-center justify-center rounded-full bg-secondary"
        >
          <Inbox class="h-5 w-5 text-muted-foreground" />
        </span>
        <p class="text-sm text-muted-foreground">
          {{ t('post.feed.unavailable') }}
        </p>
      </div>
    </div>
  </div>
</template>
