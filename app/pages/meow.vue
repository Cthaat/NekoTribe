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
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Avatar,
  AvatarFallback,
  AvatarImage
} from '@/components/ui/avatar';
import { ArrowLeft } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription
} from '@/components/ui/dialog';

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

function getInitials(name: string): string {
  return name.trim().slice(0, 2).toUpperCase() || '?';
}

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
      <!-- TODO: 未来可以把Dialog单独抽取为一个组件 -->
      <!-- “引用推文” Dialog -->
      <Dialog v-model:open="isQuoteDialogOpen">
        <DialogContent class="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle
              >{{ t('post.composePage.quote.title') }}</DialogTitle
            >
            <DialogDescription
              >{{
                t('post.composePage.quote.description')
              }}</DialogDescription
            >
          </DialogHeader>

          <!-- 【核心修改】根据数据状态显示不同的内容 -->
          <ScrollArea class="max-h-[60vh] py-4 pr-4">
            <!-- 1. 加载状态 -->
            <div
              v-if="isDialogLoading"
              class="space-y-3"
            >
              <Skeleton
                v-for="item in 4"
                :key="item"
                class="h-24 rounded-lg"
              />
            </div>

            <!-- 2. 错误状态 -->
            <div
              v-else-if="dialogError"
              class="text-center text-destructive"
            >
              <p>{{ dialogError }}</p>
            </div>

            <!-- 3. 空状态 -->
            <div
              v-else-if="selectableTweets.length === 0"
              class="text-center text-muted-foreground"
            >
              <p>{{ t('post.composePage.quote.empty') }}</p>
            </div>

            <!-- 4. 成功状态 -->
            <div v-else class="grid gap-4">
              <Button
                v-for="tweet in selectableTweets"
                :key="tweet.id"
                type="button"
                variant="outline"
                class="h-auto w-full justify-start rounded-lg p-3 text-left"
                @click="handleSelectQuote(tweet)"
              >
                <div class="flex min-w-0 gap-3">
                  <Avatar class="h-8 w-8">
                    <AvatarImage
                      :src="tweet.author.avatarUrl"
                      :alt="tweet.author.name"
                    />
                    <AvatarFallback>
                      {{ getInitials(tweet.author.name) }}
                    </AvatarFallback>
                  </Avatar>
                  <div class="min-w-0 flex-1">
                    <div class="flex items-center text-sm">
                      <span class="truncate font-bold">{{
                        tweet.author.name
                      }}</span>
                      <span class="ml-1 truncate text-muted-foreground">
                        @{{ tweet.author.username }}
                      </span>
                    </div>
                    <p
                      class="mt-1 line-clamp-3 whitespace-normal text-sm leading-snug text-muted-foreground"
                    >
                      {{ tweet.content }}
                    </p>
                  </div>
                </div>
              </Button>
            </div>
          </ScrollArea>
        </DialogContent>
      </Dialog>

      <Dialog v-model:open="isReplyDialogOpen">
        <DialogContent class="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle
              >{{ t('post.composePage.reply.title') }}</DialogTitle
            >
            <DialogDescription
              >{{
                t('post.composePage.reply.description')
              }}</DialogDescription
            >
          </DialogHeader>

          <!-- 【核心修改】根据数据状态显示不同的内容 -->
          <ScrollArea class="max-h-[60vh] py-4 pr-4">
            <!-- 1. 加载状态 -->
            <div
              v-if="isDialogLoading"
              class="space-y-3"
            >
              <Skeleton
                v-for="item in 4"
                :key="item"
                class="h-24 rounded-lg"
              />
            </div>

            <!-- 2. 错误状态 -->
            <div
              v-else-if="dialogError"
              class="text-center text-destructive"
            >
              <p>{{ dialogError }}</p>
            </div>

            <!-- 3. 空状态 -->
            <div
              v-else-if="selectableTweets.length === 0"
              class="text-center text-muted-foreground"
            >
              <p>{{ t('post.composePage.reply.empty') }}</p>
            </div>

            <!-- 4. 成功状态 -->
            <div v-else class="grid gap-4">
              <Button
                v-for="tweet in selectableTweets"
                :key="tweet.id"
                type="button"
                variant="outline"
                class="h-auto w-full justify-start rounded-lg p-3 text-left"
                @click="handleSelectReply(tweet)"
              >
                <div class="flex min-w-0 gap-3">
                  <Avatar class="h-8 w-8">
                    <AvatarImage
                      :src="tweet.author.avatarUrl"
                      :alt="tweet.author.name"
                    />
                    <AvatarFallback>
                      {{ getInitials(tweet.author.name) }}
                    </AvatarFallback>
                  </Avatar>
                  <div class="min-w-0 flex-1">
                    <div class="flex items-center text-sm">
                      <span class="truncate font-bold">{{
                        tweet.author.name
                      }}</span>
                      <span class="ml-1 truncate text-muted-foreground">
                        @{{ tweet.author.username }}
                      </span>
                    </div>
                    <p
                      class="mt-1 line-clamp-3 whitespace-normal text-sm leading-snug text-muted-foreground"
                    >
                      {{ tweet.content }}
                    </p>
                  </div>
                </div>
              </Button>
            </div>
          </ScrollArea>
        </DialogContent>
      </Dialog>
    </div>
    <LoadingOverlay
      v-if="isSubmitting"
      :text="t('post.composePage.submitting')"
    />
  </div>
</template>



