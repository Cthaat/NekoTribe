<script setup lang="ts">
import { ref, useId, watch } from 'vue';
import { useFocusRestore } from '@/composables/useFocusRestore';
import { toast } from 'vue-sonner';
import type { PostVM } from '@/services';
import { v2CreateReport } from '@/api/v2/moderation';
import type { V2ModerationReportReason } from '@/types/v2';
import AnimatedNumber from '@/components/motion/AnimatedNumber.vue';
import LikeButton from '@/components/motion/LikeButton.vue';
import AppButton from '@/components/app/AppButton.vue';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { Bookmark, BookmarkCheck, Flag, Loader2, MessageCircle, Repeat, Trash2 } from 'lucide-vue-next';

const props = defineProps<{
  tweet: PostVM;
  focused: boolean;
  formattedDate: string;
  localIsBookmarked: boolean;
  bookmarkPending: boolean;
}>();
const emit = defineEmits<{
  reply: [];
  retweet: [];
  like: [action: 'like' | 'unlike'];
  bookmark: [];
  share: [];
  delete: [id: PostVM['id']];
}>();
const { t } = useAppLocale();
const localePath = useLocalePath();
const isDeleteDialogOpen = ref(false);
const isReportDialogOpen = ref(false);
const deleteFocus = useFocusRestore(isDeleteDialogOpen);
const reportFocus = useFocusRestore(isReportDialogOpen);
defineExpose({ openDelete: deleteFocus.show, openReport: reportFocus.show });
const reportId = useId();

const localLiked = ref(
  props.tweet.viewer.hasLiked
);

const likeCount = ref(props.tweet.counts.likes);

watch(
  () => props.tweet.viewer.hasLiked,
  newValue => {
    localLiked.value = newValue;
  }
);

watch(
  () => props.tweet.counts.likes,
  newValue => {
    likeCount.value = newValue;
  }
);

const isSubmittingReport = ref(false);
const reportReason = ref<V2ModerationReportReason>('spam');
const reportDescription = ref('');

const reportReasons: V2ModerationReportReason[] = [
  'spam',
  'harassment',
  'hate',
  'violence',
  'adult',
  'misinformation',
  'copyright',
  'other'
];

watch(isReportDialogOpen, open => {
  if (open) {
    reportReason.value = 'spam';
    reportDescription.value = '';
  }
});

function handleLike() {
  localLiked.value = !localLiked.value; // 切换喜欢状态
  likeCount.value += localLiked.value ? 1 : -1; // 更新喜欢计数
  if (localLiked.value) {
    toast.success(t('post.feedback.liked'));
  }
  emit('like', localLiked.value ? 'like' : 'unlike');
}

function confirmDelete() {
  isDeleteDialogOpen.value = false;
  emit('delete', props.tweet.id);
}

async function submitReport() {
  if (isSubmittingReport.value) return;
  isSubmittingReport.value = true;

  try {
    await v2CreateReport({
      target_type: 'post',
      target_id: props.tweet.id,
      reason: reportReason.value,
      description:
        reportDescription.value.trim() || undefined,
      evidence_url: localePath(`/tweet/${props.tweet.id}`)
    });
    toast.success(t('post.feedback.reported'));
    isReportDialogOpen.value = false;
    reportDescription.value = '';
    reportReason.value = 'spam';
  } catch (error) {
    toast.error(
      error instanceof Error
        ? error.message
        : t('post.feedback.reportFailed')
    );
  } finally {
    isSubmittingReport.value = false;
  }
}

</script>

<template>
  <!-- Focused Detail Mode: Timestamp + Stats Bar + Spaced Action Bar -->
  <template v-if="focused">
    <div class="mt-3 text-sm text-[var(--ink-tertiary)]">
      <time :datetime="tweet.createdAt">{{ formattedDate }}</time>
    </div>

    <div
      class="mt-3 flex flex-wrap items-center gap-5 border-y border-[var(--divider)] py-3 text-sm"
    >
      <span class="inline-flex items-center gap-1">
        <strong class="font-semibold tabular-nums text-foreground">
          <AnimatedNumber :value="tweet.counts.comments" />
        </strong>
        <span class="text-muted-foreground">{{ t('post.detail.commentsLabel') }}</span>
      </span>
      <span class="inline-flex items-center gap-1">
        <strong class="font-semibold tabular-nums text-foreground">
          <AnimatedNumber :value="tweet.counts.retweets" />
        </strong>
        <span class="text-muted-foreground">{{ t('post.detail.repostsLabel') }}</span>
      </span>
      <slot name="likers-stat">
        <span class="inline-flex items-center gap-1">
          <strong class="font-semibold tabular-nums text-foreground">
            <AnimatedNumber :value="likeCount" />
          </strong>
          <span class="text-muted-foreground">{{ t('post.detail.likesLabel') }}</span>
        </span>
      </slot>
    </div>

    <div class="mt-1.5 flex max-w-lg items-center justify-between pt-1">
      <button
        type="button"
        class="group/btn pressable inline-flex size-9 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        :aria-label="t('comment.reply')"
        @click.stop="emit('reply')"
      >
        <MessageCircle class="size-5" :stroke-width="1.75" />
      </button>

      <button
        type="button"
        class="group/btn pressable inline-flex size-9 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-[var(--repost)]/10 hover:text-[var(--repost)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        :aria-label="t('post.retweet.submit')"
        @click.stop="emit('retweet')"
      >
        <Repeat :key="tweet.counts.retweets"
          class="w3-repost size-5"
          :stroke-width="1.75"
        />
      </button>

      <LikeButton
        :liked="localLiked"
        :count="likeCount"
        hide-count
        icon-class="size-5"
        @toggle="handleLike"
      />

      <button
        type="button"
        class="group/btn pressable inline-flex size-9 items-center justify-center rounded-md transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        :class="localIsBookmarked ? 'text-primary' : 'text-muted-foreground hover:text-primary'"
        :aria-pressed="localIsBookmarked"
        :aria-label="t(localIsBookmarked ? 'post.actions.removeBookmark' : 'post.actions.addBookmark')"
        :disabled="bookmarkPending"
        @click.stop="emit('bookmark')"
      >
        <component
          :is="localIsBookmarked ? BookmarkCheck : Bookmark"
          class="size-5 transition-transform duration-150"
          :class="{ 'w3-fold fill-primary/15': localIsBookmarked }"
          :stroke-width="1.75"
        />
      </button>

      <button
        type="button"
        class="group/btn pressable inline-flex size-9 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-primary/10 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        :aria-label="t('post.actionsExtra.share')"
        @click.stop="emit('share')"
      >
        <slot name="share-icon" />
      </button>
    </div>
  </template>

  <!-- Bento Quiet Feed Action Bar -->
  <div
    v-else
    class="mt-2.5 -ml-2 flex items-center gap-5 text-[13px]"
  >
    <button
      type="button"
      class="group/btn pressable inline-flex items-center gap-1 rounded-full py-1 pr-2 text-muted-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      :aria-label="t('comment.reply')"
      data-timeline-action="reply"
      @click.stop="emit('reply')"
    >
      <span class="inline-flex size-8 items-center justify-center rounded-full transition-colors group-hover/btn:bg-primary/10">
        <MessageCircle class="size-[18px]" :stroke-width="1.75" />
      </span>
      <AnimatedNumber :value="tweet.counts.comments" hide-zero />
    </button>

    <button
      type="button"
      class="group/btn pressable inline-flex items-center gap-1 rounded-full py-1 pr-2 text-muted-foreground transition-colors hover:text-[var(--repost)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      :aria-label="t('post.retweet.submit')"
      @click.stop="emit('retweet')"
    >
      <span class="inline-flex size-8 items-center justify-center rounded-full transition-colors group-hover/btn:bg-[var(--repost)]/10">
        <Repeat :key="tweet.counts.retweets"
          class="w3-repost size-[18px]"
          :stroke-width="1.75"
        />
      </span>
      <AnimatedNumber :value="tweet.counts.retweets" hide-zero />
    </button>

    <LikeButton
      data-timeline-action="like"
      :liked="localLiked"
      :count="likeCount"
      @toggle="handleLike"
    />

    <div class="ml-auto flex items-center gap-1">
      <button
        type="button"
        class="group/btn pressable inline-flex size-8 items-center justify-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        :class="localIsBookmarked ? 'text-primary' : 'text-muted-foreground hover:text-primary'"
        :aria-pressed="localIsBookmarked"
        :aria-label="t(localIsBookmarked ? 'post.actions.removeBookmark' : 'post.actions.addBookmark')"
        data-timeline-action="bookmark"
        :disabled="bookmarkPending"
        @click.stop="emit('bookmark')"
      >
        <span class="inline-flex size-8 items-center justify-center rounded-full transition-colors group-hover/btn:bg-primary/10">
          <component
            :is="localIsBookmarked ? BookmarkCheck : Bookmark"
            class="size-[18px] transition-transform duration-150"
            :class="{ 'w3-fold fill-primary/15': localIsBookmarked }"
            :stroke-width="1.75"
          />
        </span>
      </button>

      <button
        type="button"
        class="group/btn pressable inline-flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        :aria-label="t('post.actionsExtra.share')"
        @click.stop="emit('share')"
      >
        <span class="inline-flex size-8 items-center justify-center rounded-full transition-colors group-hover/btn:bg-primary/10">
          <slot name="share-icon" />
        </span>
      </button>
    </div>
  </div>

  <Dialog v-model:open="isDeleteDialogOpen" modal>
    <DialogContent
      @escape-key-down="deleteFocus.onEscapeKeyDown"
      @close-auto-focus="deleteFocus.onCloseAutoFocus"
      class="overflow-hidden p-0 sm:max-w-md"
    >
      <DialogHeader
        class="border-b border-[var(--divider)] px-5 py-3.5"
      >
        <DialogTitle class="flex items-center gap-2 text-base">
          <span
            class="flex h-7 w-7 items-center justify-center rounded-full bg-rose-500/10 text-rose-600 dark:text-rose-400"
          >
            <Trash2 class="h-4 w-4" />
          </span>
          {{ t('post.delete.title') }}
        </DialogTitle>
        <DialogDescription class="text-xs text-muted-foreground">
          {{ t('post.delete.description') }}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter
        class="border-t border-[var(--divider)] px-5 py-3.5"
      >
        <AppButton
          variant="secondary"
          size="sm"
          class="h-9 rounded-full"
          @click="isDeleteDialogOpen = false"
        >
          {{ t('common.cancel') }}
        </AppButton>
        <AppButton
          variant="destructive"
          size="sm"
          class="h-9 rounded-full"
          @click="confirmDelete"
        >
          <Trash2 class="h-3.5 w-3.5" />
          {{ t('common.delete') }}
        </AppButton>
      </DialogFooter>
    </DialogContent>
  </Dialog>

  <Dialog v-model:open="isReportDialogOpen" modal>
    <DialogContent
      @escape-key-down="reportFocus.onEscapeKeyDown"
      @close-auto-focus="reportFocus.onCloseAutoFocus"
      class="overflow-hidden p-0 sm:max-w-md"
    >
      <DialogHeader
        class="border-b border-[var(--divider)] px-5 py-3.5"
      >
        <DialogTitle class="flex items-center gap-2 text-base">
          <span
            class="flex h-7 w-7 items-center justify-center rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400"
          >
            <Flag class="h-4 w-4" />
          </span>
          {{ t('post.report.title') }}
        </DialogTitle>
        <DialogDescription class="text-xs text-muted-foreground">
          {{ t('post.report.description') }}
        </DialogDescription>
      </DialogHeader>

      <div class="grid gap-4 px-5 py-4">
        <div class="grid gap-2">
          <Label
            :for="reportId + '-reason'"
            class="text-xs font-medium"
          >
            {{ t('post.report.reasonLabel') }}
          </Label>
          <Select v-model="reportReason">
            <SelectTrigger
              :id="reportId + '-reason'"
              class="h-10 w-full rounded-lg border bg-background shadow-xs"
            >
              <SelectValue
                :placeholder="t('post.report.reasonPlaceholder')"
              />
            </SelectTrigger>
            <SelectContent>
              <SelectItem
                v-for="reason in reportReasons"
                :key="reason"
                :value="reason"
              >
                {{
                  t(`moderation.filters.reasons.${reason}`)
                }}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div class="grid gap-2">
          <Label
            :for="reportId + '-description'"
            class="text-xs font-medium"
          >
            {{ t('post.report.descriptionLabel') }}
          </Label>
          <Textarea
            :id="reportId + '-description'"
            v-model="reportDescription"
            :placeholder="t('post.report.descriptionPlaceholder')"
            class="min-h-24 resize-none rounded-lg border bg-background shadow-xs"
            maxlength="1000"
          />
          <p class="text-[11px] text-muted-foreground">
            {{
              t('post.report.descriptionHint', {
                count: reportDescription.length
              })
            }}
          </p>
        </div>
      </div>

      <DialogFooter
        class="border-t border-[var(--divider)] px-5 py-3.5"
      >
        <AppButton
          variant="secondary"
          size="sm"
          class="h-9 rounded-full"
          :disabled="isSubmittingReport"
          @click="isReportDialogOpen = false"
        >
          {{ t('common.cancel') }}
        </AppButton>
        <AppButton
          variant="destructive"
          size="sm"
          class="h-9 rounded-full"
          :disabled="isSubmittingReport"
          @click="submitReport"
        >
          <Loader2
            v-if="isSubmittingReport"
            class="h-3.5 w-3.5 motion-safe:animate-spin"
          />
          <Flag v-else class="h-3.5 w-3.5" />
          {{
            isSubmittingReport
              ? t('post.report.submitting')
              : t('post.report.submit')
          }}
        </AppButton>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
