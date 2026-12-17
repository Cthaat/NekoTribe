<!--
  转发/引用帖子弹窗组件：展示被转发原帖摘要并提供可选引用附言输入。
  通过 v-model:open 与父组件同步显隐，关闭时自动清空输入内容，确认时派发 submit-retweet 事件交由父级提交。
-->
<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { PropType } from 'vue';
import type { PostVM } from '@/types/posts';
import { Repeat2, X } from 'lucide-vue-next';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter
} from '@/components/ui/dialog';
import {
  Avatar,
  AvatarFallback,
  AvatarImage
} from '@/components/ui/avatar';
import { Textarea } from '@/components/ui/textarea';
import { Button } from '@/components/ui/button';

const props = defineProps({
  open: {
    type: Boolean,
    default: false
  },
  tweet: {
    type: Object as PropType<PostVM>,
    required: true
  },
  isSubmitting: {
    type: Boolean,
    default: false
  }
});

const emit = defineEmits(['update:open', 'submit-retweet']);
const { t } = useAppLocale();

// 用户输入的引用转发附言（可留空表示纯转发）
const quoteContent = ref('');

// 桥接外部受控 open prop 与内部 Dialog v-model
const internalOpen = computed({
  get: () => props.open,
  set: value => emit('update:open', value)
});

// 头像加载失败时的回退文字：取作者用户名首两位大写，缺省使用 NT
const authorInitials = computed(() =>
  (props.tweet.author.username ?? 'NT')
    .substring(0, 2)
    .toUpperCase()
);

/** 提交转发事件；父级提交中（isSubmitting）时忽略重复点击。 */
function handleRetweet(): void {
  if (props.isSubmitting) return;
  emit('submit-retweet', {
    content: quoteContent.value,
    originalTweetId: props.tweet.id
  });
}

// 弹窗关闭后重置附言草稿，避免下次打开残留下一次的输入
watch(internalOpen, isOpen => {
  if (!isOpen) {
    quoteContent.value = '';
  }
});
</script>

<template>
  <Dialog v-model:open="internalOpen">
    <DialogContent
      class="overflow-hidden rounded-xl border-border/60 p-0 sm:max-w-[525px]"
    >
      <DialogHeader
        class="border-b border-border/60 bg-background/60 px-5 py-3 backdrop-blur"
      >
        <DialogTitle
          class="flex items-center gap-2 text-base font-semibold tracking-tight"
        >
          <span
            class="flex h-7 w-7 items-center justify-center rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
          >
            <Repeat2 class="h-4 w-4" />
          </span>
          {{ t('post.retweet.title') }}
        </DialogTitle>
      </DialogHeader>

      <!-- 附言输入框与原帖引用预览卡片 -->
      <div class="grid gap-4 px-5 py-4">
        <Textarea
          v-model="quoteContent"
          :placeholder="t('post.retweet.placeholder')"
          class="min-h-[96px] resize-none rounded-lg border-border/60 bg-muted/20 shadow-xs focus-visible:ring-2 focus-visible:ring-ring/20"
        />

        <div class="rounded-lg border border-border/60 bg-muted/30 p-3">
          <div class="flex items-center gap-2">
            <Avatar class="h-7 w-7 ring-1 ring-border">
              <AvatarImage
                :src="tweet.author.avatarUrl"
                :alt="tweet.author.username"
              />
              <AvatarFallback
                class="bg-primary/10 text-[10px] font-semibold text-primary"
              >
                {{ authorInitials }}
              </AvatarFallback>
            </Avatar>
            <span class="truncate text-sm font-semibold tracking-tight">
              {{ tweet.author.name }}
            </span>
            <span class="truncate text-xs text-muted-foreground">
              @{{ tweet.author.username }}
            </span>
          </div>
          <p
            class="mt-2 line-clamp-3 whitespace-pre-wrap text-sm text-muted-foreground"
          >
            {{ tweet.content }}
          </p>
        </div>
      </div>

      <DialogFooter
        class="flex flex-col-reverse gap-2 border-t border-border/60 bg-background/60 px-5 py-3 backdrop-blur sm:flex-row sm:justify-end"
      >
        <Button
          variant="outline"
          class="h-9 rounded-md shadow-xs"
          :disabled="isSubmitting"
          @click="internalOpen = false"
        >
          <X class="h-3.5 w-3.5" />
          {{ t('common.cancel') }}
        </Button>
        <Button
          class="h-9 rounded-md shadow-xs"
          :disabled="isSubmitting"
          @click="handleRetweet"
        >
          <Repeat2 class="h-3.5 w-3.5" />
          <span v-if="!isSubmitting">
            {{ t('post.retweet.submit') }}
          </span>
          <span v-else>
            {{ t('post.retweet.submitting') }}
          </span>
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
