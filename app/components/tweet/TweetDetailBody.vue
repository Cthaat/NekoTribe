<script lang="ts" setup>
import type { CreatePostFormVM, PostVM } from '@/services';
import TweetCard from '@/components/TweetCard.vue';
import PostLikersDialog from '@/components/PostLikersDialog.vue';
import BookmarkCollectionPickerDialog from '@/components/b21/BookmarkCollectionPickerDialog.vue';
import PostRevisionsDialog from '@/components/b21/PostRevisionsDialog.vue';
import TweetCardSkeleton from '@/components/TweetCardSkeleton.vue';
import TweetList from '@/components/TweetList.vue';
import CommentSection from '@/components/CommentSection.vue';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import TweetComposer from '@/components/TweetComposer.vue';
import { Button } from '@/components/ui/button';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle
} from '@/components/ui/dialog';
import {
  AlertTriangle, CornerDownLeft, Loader2, MessageSquare, Pencil, Sparkles
} from 'lucide-vue-next';
import AiPostReadingTools from '@/components/b23/AiPostReadingTools.vue';
import type { TweetDiscussion } from '@/composables/useTweetDiscussion';

const props = defineProps<{
  discussion: TweetDiscussion;
  canEditTweet: boolean;
  handleDeleteTweet: (id: number) => Promise<void>;
  handleRetweetTweet: (post: PostVM) => void;
  handleSubmitRetweet: (payload: { content: string; originalTweetId: number }) => Promise<void>;
  handleLikeTweet: (post: PostVM, action: 'like' | 'unlike') => Promise<void>;
  handleBookmarkTweet: (post: PostVM, action: 'mark' | 'unmark', settle?: (saved?: boolean) => void) => Promise<void>;
  onB21BookmarkChanged: (payload: { postId: number; isBookmarked?: boolean }) => void;
  handleSubmitPostReply: (form: CreatePostFormVM) => Promise<void>;
}>();
const emit = defineEmits<{ edit: [] }>();

const {
  t, localePath, preferenceStore, b23AiReadingEnabled, b21Enabled, currentPostId,
  citedCommentId, tweet, comments, pendingCommentLikeIds, commentToDelete, deletingComment,
  relatedPosts, relatedKind, detailTab, detailTabTransition, commentPending, summaryPending,
  relatedPending, commentError, relatedError, relatedTotal, relatedHasNext, isRetweetModalOpen,
  selectedTweetForRetweet, isSubmittingRetweet, isReplyComposerOpen, selectedTweetForReply,
  isSubmittingReplyPost, replyComposerRef, openDiscussionSummary, loadComments,
  loadMoreRelatedPosts, selectDetailTab, handleReplyTweet, handleLikeTweetComment,
  handleTweetComment, handleReplyTweetComment, requestCommentDelete, confirmCommentDelete,
  closeReplyComposer
} = props.discussion;
</script>

<template>
  <div v-if="tweet" class="space-y-3 pt-1">
    <TweetCard
      :tweet="tweet"
      focused
      @delete-tweet="handleDeleteTweet"
      @reply-tweet="handleReplyTweet"
      @retweet-tweet="handleRetweetTweet"
      @like-tweet="handleLikeTweet"
      @bookmark-tweet="handleBookmarkTweet"
    >
      <template
        v-if="preferenceStore.isLoggedIn && tweet.id === currentPostId"
        #likers-stat
      >
        <PostLikersDialog
          :key="currentPostId"
          :post-id="currentPostId"
        >
          <template #trigger>
            <button
              type="button"
              class="pressable inline-flex items-center gap-1 rounded-sm hover:underline"
            >
              <strong class="font-semibold tabular-nums text-foreground">
                {{ tweet.counts.likes }}
              </strong>
              <span class="text-muted-foreground">{{ t('post.detail.likesLabel') }}</span>
            </button>
          </template>
        </PostLikersDialog>
      </template>
    </TweetCard>

    <div
      v-if="preferenceStore.isLoggedIn && tweet.id === currentPostId"
      class="flex flex-wrap items-center gap-1 rounded-xl border border-border/70 bg-card/60 p-2"
    >
      <Button
        type="button"
        variant="secondary"
        size="sm"
        class="h-8 gap-1 px-2 text-xs"
        @click="handleReplyTweet(tweet)"
      >
        <CornerDownLeft class="size-3.5 text-primary" />
        <span>{{ t('post.detail.writeReplyPost') }}</span>
      </Button>
      <Button
        v-if="tweet.visibility === 'public' && tweet.content.trim() && citedCommentId === undefined"
        type="button"
        variant="outline"
        size="sm"
        class="h-8 gap-1 px-2 text-xs"
        :disabled="summaryPending"
        @click="openDiscussionSummary"
      >
        <Sparkles class="size-3.5 text-primary" />
        <span>{{ t(summaryPending ? 'common.loading' : 'aiWriting.summarizePost') }}</span>
      </Button>
      <BookmarkCollectionPickerDialog
        v-if="b21Enabled"
        :post-id="currentPostId"
        @changed="onB21BookmarkChanged"
      />
      <PostRevisionsDialog
        v-if="b21Enabled"
        :post-id="currentPostId"
      />
      <AiPostReadingTools
        v-if="b23AiReadingEnabled"
        :post-id="tweet.id"
        :content="tweet.content"
      />
      <Button
        v-if="canEditTweet"
        type="button"
        variant="outline"
        size="sm"
        class="h-8 gap-1 px-2 text-xs shadow-none"
        @click="emit('edit')"
      >
        <Pencil class="size-3.5" />
        <span>{{ t('post.actions.edit') }}</span>
      </Button>
    </div>

    <RetweetModal
      v-if="selectedTweetForRetweet"
      v-model:open="isRetweetModalOpen"
      :tweet="selectedTweetForRetweet"
      :is-submitting="isSubmittingRetweet"
      @submit-retweet="handleSubmitRetweet"
    />
    <Dialog v-model:open="isReplyComposerOpen">
      <DialogContent
        class="flex max-h-[88vh] max-w-2xl flex-col overflow-hidden rounded-xl border border-border/80 bg-card p-0"
      >
        <DialogHeader
          class="border-b border-[var(--divider)] px-5 py-4"
        >
          <div class="flex items-start gap-3">
            <span
              class="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-secondary text-primary"
            >
              <MessageSquare class="h-3.5 w-3.5" />
            </span>
            <div class="min-w-0 grid gap-1">
              <DialogTitle
                class="text-base font-semibold tracking-tight"
              >
                {{ t('post.replies.composeTitle') }}
              </DialogTitle>
              <DialogDescription class="text-xs">
                {{ t('post.replies.composeDescription') }}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>
        <div class="overflow-y-auto px-5 py-4">
          <TweetComposer
            v-if="selectedTweetForReply"
            ref="replyComposerRef"
            :reply-to="selectedTweetForReply"
            :is-submitting="isSubmittingReplyPost"
            @clear-reply="closeReplyComposer"
            @open-reply-dialog="isReplyComposerOpen = true"
            @submit="handleSubmitPostReply"
          />
        </div>
      </DialogContent>
    </Dialog>

    <section class="space-y-4 pt-2">
      <Tabs
        v-if="preferenceStore.isLoggedIn && citedCommentId === undefined"
        :model-value="detailTab"
        class="w-full"
        @update:model-value="selectDetailTab"
      >
        <TabsList variant="underline" class="gap-6">
          <TabsTrigger value="comments" class="flex-none gap-1.5 rounded-none px-1 py-2.5 text-sm">
            <span>{{ t('comment.title') }}</span>
            <span
              v-if="comments.length > 0"
              class="text-xs font-normal tabular-nums text-[var(--ink-tertiary)]"
            >
              {{ comments.length }}
            </span>
          </TabsTrigger>
          <TabsTrigger value="replies" class="flex-none gap-1.5 rounded-none px-1 py-2.5 text-sm">
            <span>{{ t('post.replies.title') }}</span>
            <span
              v-if="detailTab === 'replies' && relatedTotal > 0"
              class="text-xs font-normal tabular-nums text-[var(--ink-tertiary)]"
            >
              {{ relatedTotal }}
            </span>
          </TabsTrigger>
          <TabsTrigger value="retweets" class="flex-none gap-1.5 rounded-none px-1 py-2.5 text-sm">
            <span>{{ t('post.reposts.title') }}</span>
            <span
              v-if="detailTab === 'retweets' && relatedTotal > 0"
              class="text-xs font-normal tabular-nums text-[var(--ink-tertiary)]"
            >
              {{ relatedTotal }}
            </span>
          </TabsTrigger>
        </TabsList>
      </Tabs>

      <Transition :name="detailTabTransition" mode="out-in">
        <div
          v-if="preferenceStore.isLoggedIn && citedCommentId === undefined && detailTab !== 'comments'"
          :key="detailTab"
        >
          <div
            v-if="relatedPending && relatedPosts.length === 0"
            class="space-y-3"
          >
            <TweetCardSkeleton v-for="i in 2" :key="i" />
          </div>

          <div
            v-else-if="relatedError && relatedPosts.length === 0"
            class="flex flex-col items-center justify-center gap-2 rounded-xl border border-border bg-card py-10 text-center shadow-xs"
          >
            <span
              class="flex h-11 w-11 items-center justify-center rounded-full bg-rose-500/10"
            >
              <AlertTriangle class="h-5 w-5 text-rose-500" />
            </span>
            <div class="grid gap-1">
              <p class="text-sm font-medium">
                {{ t('post.replies.loadFailed') }}
              </p>
              <p class="text-xs text-muted-foreground">{{ relatedError }}</p>
            </div>
          </div>

          <TweetList
            v-else-if="relatedPosts.length > 0"
            :tweets="relatedPosts"
            :show-relation-context="false"
            @delete-tweet="handleDeleteTweet"
            @reply-tweet="handleReplyTweet"
            @retweet-tweet="handleRetweetTweet"
            @like-tweet="handleLikeTweet"
            @bookmark-tweet="handleBookmarkTweet"
          />

          <AppEmptyState
            v-else
            :title="t(relatedKind === 'replies' ? 'post.replies.empty' : 'post.reposts.empty')"
            compact
          />

          <div
            v-if="relatedPosts.length > 0 || relatedHasNext"
            class="grid gap-2 py-2 empty:hidden"
          >
            <p
              v-if="relatedError"
              class="text-center text-xs text-destructive"
            >
              {{ relatedError }}
            </p>
            <Button
              v-if="relatedHasNext"
              variant="outline"
              size="sm"
              class="mx-auto"
              :disabled="relatedPending"
              @click="loadMoreRelatedPosts"
            >
              <Loader2
                v-if="relatedPending"
                class="h-3.5 w-3.5 animate-spin"
              />
              {{
                relatedPending
                  ? t('post.replies.loading')
                  : t(relatedError ? 'common.retry' : relatedKind === 'replies' ? 'post.replies.loadMore' : 'post.reposts.loadMore')
              }}
            </Button>
          </div>
        </div>

        <div v-else key="comments">
          <div v-if="citedCommentId !== undefined" class="mb-3 flex flex-wrap items-center justify-between gap-2">
            <p v-if="!commentPending && !commentError && !comments.length" role="status">{{ t('aiKnowledge.citedCommentMissing') }}</p>
            <NuxtLink :to="localePath(`/tweet/${currentPostId}`)" class="text-sm text-primary underline">{{ t('aiKnowledge.allComments') }}</NuxtLink>
          </div>
          <div v-if="commentPending" class="px-4 py-6" role="status">
            <Loader2 class="h-5 w-5 animate-spin" :aria-label="t('common.loading')" />
          </div>
          <div v-else-if="commentError" class="grid justify-items-start gap-2 rounded-xl border border-border bg-card p-6 shadow-xs">
            <p role="alert">{{ t('comment.feedback.loadFailed') }}</p>
            <Button variant="outline" size="sm" @click="loadComments">{{ t('common.retry') }}</Button>
          </div>
          <CommentSection
            v-else
            :comments="comments"
            :post-id="tweet.id"
            :show-header="citedCommentId !== undefined || !preferenceStore.isLoggedIn"
            :pending-like-ids="pendingCommentLikeIds"
            @like-comment="handleLikeTweetComment"
            :submit-reply="handleReplyTweetComment"
            enable-delete
            @delete-comment="requestCommentDelete"
            @send-reply="handleTweetComment"
          />
        </div>
      </Transition>
    </section>
    <Dialog
      :open="commentToDelete !== null"
      @update:open="open => { if (!open && !deletingComment) commentToDelete = null; }"
    >
      <DialogContent class="rounded-xl border border-border/80 bg-card">
        <DialogHeader>
          <DialogTitle>{{ t('comment.deleteConfirmTitle') }}</DialogTitle>
          <DialogDescription>{{ t('comment.deleteConfirmBody') }}</DialogDescription>
        </DialogHeader>
        <div class="flex justify-end gap-2">
          <Button variant="outline" size="sm" :disabled="deletingComment" @click="commentToDelete = null">
            {{ t('common.cancel') }}
          </Button>
          <Button variant="destructive" size="sm" :disabled="deletingComment" @click="confirmCommentDelete">
            {{ t('comment.delete') }}
          </Button>
        </div>
      </DialogContent>
    </Dialog>

    <slot />
  </div>
</template>
