<!--
  发帖创作页（/meow）：
  承载 TweetComposer 完成原创帖、引用帖、回复帖以及草稿发布，
  启动时消费由 AI 写作页暂存的一次性草稿（takeAiPostDraft），并提供“选择引用推文 / 选择回复推文”两个互斥的预览选择弹窗。
  提交过程校验 authQueueFor 修订号与组件存活状态，防止身份切换或页面卸载后发生误跳转，并对未确认发帖错误做专门提示。
-->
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
const localePath = useLocalePath();
const { t } = useAppLocale();
const app = useNuxtApp();
const auth = authQueueFor(app);
// 提取跨页暂存的 AI 写作草稿（与当前 auth.revision 绑定，读取一次即消费）
const initialDraft = takeAiPostDraft(app, auth.revision);

// 提取作者名称前两个字符作为头像加载失败时的回退占位
function getInitials(name: string): string {
  return name.trim().slice(0, 2).toUpperCase() || '?';
}

// 引用/回复目标选择弹窗的开关及互斥选中的目标推文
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

// 选中引用目标时清空回复目标，确保单次发帖仅关联一种关系
function handleSelectQuote(tweet: PreviewPostVM) {
  tweetToQuote.value = tweet;
  tweetToReply.value = undefined;
  isQuoteDialogOpen.value = false;
}
// 选中回复目标时清空引用目标
function handleSelectReply(tweet: PreviewPostVM) {
  tweetToReply.value = tweet;
  tweetToQuote.value = undefined;
  isReplyDialogOpen.value = false;
}

// 校验预览推文 ID 为正有限数字，无效时返回 null 避免传出非法外键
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

// 懒加载最近 10 条首页时间线预览帖，供引用/回复选择弹窗复用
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

// 两个选择弹窗均在首次打开且候选列表为空时按需拉取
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
// 组件存活标记，卸载后阻止在途发布回调更新状态或执行路由跳转
let composerActive = true;
onBeforeUnmount(() => { composerActive = false; });
// 3. 【核心修改】创建 handleTweetSubmit 方法来处理子组件上报的数据
async function handleTweetSubmit(
  submitForm: CreatePostFormVM
) {
  // 提交防重，且在认证身份切换期间拒绝发布
  if (isSubmitting.value || auth.isIdentityChanging) return;
  const revision = auth.revision;
  const isCurrent = () => composerActive && !auth.isIdentityChanging && auth.revision === revision;
  isSubmitting.value = true;
  submissionError.value = null;

  try {
    // 优先使用表单自身携带的目标 ID，否则回退到当前弹窗选中的回复/引用推文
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
    // 请求超时或回执不明确导致无法确认是否入库时，向用户展示专门的未确认警示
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

// 发帖或发布草稿成功后的统一收尾：给出成功提示、清理引用/回复绑定并跳转回首页
async function finishPublication() {
  toast.success(t('post.composePage.publishSuccess'));
  tweetToReply.value = undefined;
  tweetToQuote.value = undefined;
  await navigateTo(localePath('/'));
}
</script>

<template>
  <div class="relative min-h-screen overflow-x-clip">
    <!-- 
    我们将移除外层的 `hidden md:block`，让页面在所有设备上都可见。
    并调整一些间距，让布局更和谐。
  -->
    <div class="mx-auto max-w-[640px] px-3 py-5 sm:px-6 sm:py-8">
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

      <!-- “回复推文” Dialog -->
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



