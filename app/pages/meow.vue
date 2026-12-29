<script setup lang="ts">
import type {
  CreatePostFormVM,
  PreviewPostVM
} from '@/types/posts';
import {
  UnconfirmedPostError,
  v2CreatePost,
  v2ListPostPreviews
} from '@/services';
import { toast } from 'vue-sonner';
import { ArrowLeft } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import ComposerPostDialog from '@/components/composer/ComposerPostDialog.vue';

import TweetComposer from '@/components/TweetComposer.vue';
import { authQueueFor } from '@/services/auth-request-queue';
import { takeAiPostDraft } from '@/utils/ai-post-draft';
const route = useRoute();
const localePath = useLocalePath();
const { t } = useAppLocale();
const app = useNuxtApp();
const auth = authQueueFor(app);
const rawTagParam = Array.isArray(route.query.tag) ? route.query.tag[0] : route.query.tag;
const tagDraft = typeof rawTagParam === 'string' && rawTagParam.trim()
  ? `#${rawTagParam.trim().replace(/^#+/, '')} `
  : '';
const initialDraft = takeAiPostDraft(app, auth.revision) || tagDraft;

const isQuoteDialogOpen = ref(false);
const isReplyDialogOpen = ref(false);
const tweetToQuote = ref<PreviewPostVM | undefined>(
  undefined
);
const tweetToReply = ref<PreviewPostVM | undefined>(
  undefined
);

const selectableTweets = ref<PreviewPostVM[]>([]); // 存储从 API 获取的推文
const isDialogLoading = ref(false); // 控制 Dialog 内部的加载状态
const dialogError = ref<string | null>(null); // 存储 Dialog 获取数据的错误信息

function handleSelectQuote(tweet: PreviewPostVM) {
  tweetToQuote.value = tweet;
  tweetToReply.value = undefined;
  isQuoteDialogOpen.value = false;
}
function handleSelectReply(tweet: PreviewPostVM) {
  tweetToReply.value = tweet;
  tweetToQuote.value = undefined;
  isReplyDialogOpen.value = false;
}

function previewPostId(
  tweet: PreviewPostVM | undefined
): number | null {
  const id = tweet?.id;
  if (
    typeof id !== 'number' ||
    !Number.isFinite(id) ||
    id <= 0
  ) {
    return null;
  }
  return id;
}

async function loadSelectableTweets(): Promise<void> {
  isDialogLoading.value = true;
  dialogError.value = null;

  try {
    const result = await v2ListPostPreviews({
      page: 1,
      pageSize: 10,
      sort: 'newest',
      timeline: 'home'
    });
    selectableTweets.value = result.items;
  } catch {
    dialogError.value = t('post.composePage.loadSelectableFailed');
  } finally {
    isDialogLoading.value = false;
  }
}

watch(isQuoteDialogOpen, async isOpen => {
  if (isOpen && selectableTweets.value.length === 0) {
    await loadSelectableTweets();
  }
});

watch(isReplyDialogOpen, async isOpen => {
  if (isOpen && selectableTweets.value.length === 0) {
    await loadSelectableTweets();
  }
});

const isSubmitting = ref(false); // 控制提交状态
const submissionError = ref<string | null>(null); // 存储提交错误信息
let composerActive = true;
onBeforeUnmount(() => { composerActive = false; });
// 3. 【核心修改】创建 handleTweetSubmit 方法来处理子组件上报的数据
async function handleTweetSubmit(
  submitForm: CreatePostFormVM
) {
  if (isSubmitting.value || auth.isIdentityChanging) return;
  const revision = auth.revision;
  const isCurrent = () => composerActive && !auth.isIdentityChanging && auth.revision === revision;
  isSubmitting.value = true;
  submissionError.value = null;

  try {
    const replyToPostId =
      submitForm.replyToPostId ?? previewPostId(tweetToReply.value);
    const quotedPostId =
      submitForm.quotedPostId ?? previewPostId(tweetToQuote.value);

    await v2CreatePost({
      ...submitForm,
      replyToPostId,
      repostOfPostId: null,
      quotedPostId
    });

    if (!isCurrent()) return;
    await finishPublication();
  } catch (err) {
    if (!isCurrent()) return;
    if (err instanceof UnconfirmedPostError) {
      submissionError.value = t('post.feedback.postUnconfirmed');
      toast.error(submissionError.value);
      return;
    }
    submissionError.value =
      err instanceof Error
        ? err.message
        : t('post.composePage.submitUnknownError');
    toast.error(
      t('post.composePage.publishFailed', {
        message: submissionError.value
      })
    );
  } finally {
    if (composerActive) isSubmitting.value = false;
  }
}

async function finishPublication() {
  toast.success(t('post.composePage.publishSuccess'));
  tweetToReply.value = undefined;
  tweetToQuote.value = undefined;
  await navigateTo(localePath('/'));
}
</script>

<template>
  <div class="relative overflow-x-clip">
    <div class="mx-auto max-w-2xl space-y-4 px-3 py-5 sm:px-6 sm:py-6">
      <div class="flex items-center justify-between gap-2">
        <h1 class="text-xl font-semibold tracking-tight text-foreground">
          {{ t('nav.main.meow') }}
        </h1>
        <Button variant="ghost" size="sm" as-child>
          <NuxtLink :to="localePath('/')">
            <ArrowLeft class="size-3.5" aria-hidden="true" />
            <span>{{ t('nav.main.home') }}</span>
          </NuxtLink>
        </Button>
      </div>
      <div>
        <TweetComposer
          @open-quote-dialog="isQuoteDialogOpen = true"
          @open-reply-dialog="isReplyDialogOpen = true"
          @clear-quote="tweetToQuote = undefined"
          @clear-reply="tweetToReply = undefined"
          @submit="handleTweetSubmit"
          @draft-published="finishPublication"
          :quote-to="tweetToQuote"
          :reply-to="tweetToReply"
          :is-submitting="isSubmitting"
          :initial-draft="initialDraft"
        />
      </div>
      <ComposerPostDialog
        v-model:open="isQuoteDialogOpen"
        :title="t('post.composePage.quote.title')"
        :description="t('post.composePage.quote.description')"
        :empty="t('post.composePage.quote.empty')"
        :is-dialog-loading="isDialogLoading"
        :dialog-error="dialogError"
        :selectable-tweets="selectableTweets"
        @select="handleSelectQuote"
      />
      <ComposerPostDialog
        v-model:open="isReplyDialogOpen"
        :title="t('post.composePage.reply.title')"
        :description="t('post.composePage.reply.description')"
        :empty="t('post.composePage.reply.empty')"
        :is-dialog-loading="isDialogLoading"
        :dialog-error="dialogError"
        :selectable-tweets="selectableTweets"
        @select="handleSelectReply"
      />
    </div>
    <LoadingOverlay
      v-if="isSubmitting"
      :text="t('post.composePage.submitting')"
    />
  </div>
</template>
