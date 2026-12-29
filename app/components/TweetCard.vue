<script setup lang="ts">
import { computed, ref, useTemplateRef } from 'vue';
import { toast } from 'vue-sonner';
import type { PostVM } from '@/services';
import { v2SendRecommendationFeedback, type RecommendationAction } from '@/api/v2/posts';
import UserAvatar from '@/components/UserAvatar.vue';
import { formatFullTime, formatRelativeTime } from '@/utils/relativeTime';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import {
  BadgeCheck, BookmarkCheck, BookmarkPlus, BrainCircuit, Check, EyeOff, Flag,
  ListFilter, MoreHorizontal, Pencil, Pin, PinOff, Share, Trash2
} from 'lucide-vue-next';
import { useTweetStore } from '@/stores/tweetStore';
import TweetCardBody from './TweetCardBody.vue';
import TweetCardActions from './TweetCardActions.vue';
import { useCopyFeedback } from '@/composables/useCopyFeedback';

const preferenceStore = usePreferenceStore();
const tweetStore = useTweetStore();
const { t, locale } = useAppLocale();
const localePath = useLocalePath();

const emit = defineEmits([
  'delete-tweet',
  'reply-tweet',
  'retweet-tweet',
  'like-tweet',
  'bookmark-tweet',
  'toggle-profile-pin'
]);

const props = withDefaults(
  defineProps<{
    tweet: PostVM;
    showRelationContext?: boolean;
    pinnedOnProfile?: boolean;
    canManageProfilePin?: boolean;
    profilePinPending?: boolean;
    keyboardNavigation?: boolean;
    focused?: boolean;
  }>(),
  {
    showRelationContext: true,
    focused: false
  }
);

const authorPath = computed(() => localePath(`/user/${props.tweet.author.id}/profile`));

// 计算属性，判断这条推文是否属于当前登录用户
const isOwnTweet = computed(
  () => preferenceStore.isLoggedIn && props.tweet.author.id === preferenceStore.preferences.user.id
);

// 格式化时间戳
const formattedDate = computed(() => formatFullTime(props.tweet.createdAt, locale.value));
const relativeDate = computed(() => formatRelativeTime(props.tweet.createdAt, locale.value));

const bookmarkIntent = ref<boolean>();
const localIsBookmarked = computed(() => bookmarkIntent.value ?? props.tweet.viewer.hasBookmarked);
const actions = useTemplateRef('actions');
const menuButton = useTemplateRef('menuButton');

async function handleShare(): Promise<void> {
  const path = localePath(`/tweet/${props.tweet.id}`);
  const url = import.meta.client ? new URL(path, window.location.origin).href : path;
  try {
    await navigator.clipboard.writeText(url);
    markShareCopied('share');
    toast.success(t('post.actionsExtra.linkCopied'));
  } catch {
    toast.info(url);
  }
}

const { isCopied: isShareCopied, markCopied: markShareCopied } = useCopyFeedback();

function handleBookmark() {
  if (bookmarkIntent.value !== undefined) return;
  bookmarkIntent.value = !localIsBookmarked.value;
  emit('bookmark-tweet', props.tweet, bookmarkIntent.value ? 'mark' : 'unmark', async (saved?: boolean) => {
    await nextTick();
    bookmarkIntent.value = undefined;
    if (saved !== undefined) toast.success(t(saved ? 'post.feedback.bookmarked' : 'post.feedback.unbookmarked'));
  });
}

const feedbackBusy = ref(false);
async function sendRecommendationFeedback(action: RecommendationAction) {
  if (feedbackBusy.value) return;
  feedbackBusy.value = true;
  try {
    if (await v2SendRecommendationFeedback(props.tweet.id, action)) {
      toast.success(t('post.feedback.recommendationSaved'));
    } else {
      toast.error(t('post.feedback.recommendationFailed'));
    }
  } catch {
    toast.error(t('post.feedback.recommendationFailed'));
  } finally {
    feedbackBusy.value = false;
  }
}

function openPost(event: MouseEvent | KeyboardEvent) {
  if (props.focused || event.defaultPrevented) return;
  if ('key' in event) {
    event.preventDefault();
    if (event.repeat) return;
  }
  tweetStore.setSelectedTweet(props.tweet);
  navigateTo(localePath(`/tweet/${props.tweet.id}`));
}
</script>

<template>
  <article
    @click.stop="openPost"
    @keydown.enter.self="openPost"
    @keydown.space.self="openPost"
    :aria-label="t('post.detail.headerTitle') + ' · ' + tweet.author.username"
    :data-timeline-post="keyboardNavigation ? '' : undefined"
    :tabindex="focused ? undefined : 0"
    class="bento-card group relative transition-[border-color,background-color,box-shadow] duration-150"
    :class="
      focused
        ? 'p-5 cursor-default'
        : 'px-4 pt-4 pb-3 hover:border-foreground/15 hover:shadow-sm dark:hover:bg-accent/25 cursor-pointer focus-visible:outline-2 focus-visible:outline-ring'
    "
  >
    <p
      v-if="pinnedOnProfile"
      class="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-muted-foreground"
      :class="focused ? '' : 'pl-11 sm:pl-14'"
    >
      <Pin class="size-3.5" />{{ t('post.profilePin.label') }}
    </p>

    <div
      class="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3"
      :class="focused ? 'items-center' : 'items-start'"
    >
      <!-- Avatar -->
      <NuxtLink :to="authorPath"
        class="pressable shrink-0"
        :class="focused ? 'col-start-1 row-start-1' : 'col-start-1 row-start-1 row-span-2 pt-0.5'"
        :aria-label="tweet.author.name || tweet.author.username"
        @click.stop
      >
        <UserAvatar
          :src="tweet.author.avatarUrl"
          :name="tweet.author.name"
          :username="tweet.author.username"
          :seed="tweet.author.id"
          :size="focused ? 'lg' : 'md'"
        />
      </NuxtLink>

      <!-- Header Row -->
      <div
        class="col-start-2 row-start-1 flex min-w-0 justify-between gap-2"
        :class="focused ? 'items-center' : 'items-start'"
      >
        <div
          v-if="focused"
          class="flex min-w-0 flex-col"
        >
          <div class="flex items-center gap-1">
            <NuxtLink :to="authorPath"
              class="cursor-pointer truncate text-[16px] font-semibold leading-tight text-foreground hover:underline"
              @click.stop
            >
              {{ tweet.author.name || tweet.author.username }}
            </NuxtLink>
            <BadgeCheck
              v-if="tweet.author.verified"
              class="size-4 shrink-0 text-primary"
            />
          </div>
          <NuxtLink :to="authorPath"
            class="cursor-pointer truncate text-[13px] text-[var(--ink-tertiary)] hover:underline"
            @click.stop
          >
            @{{ tweet.author.username }}
          </NuxtLink>
        </div>

        <div
          v-else
          class="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 pt-0.5"
        >
          <NuxtLink :to="authorPath"
            class="truncate text-[15px] font-semibold leading-tight text-foreground hover:underline"
            @click.stop
          >
            {{ tweet.author.name || tweet.author.username }}
          </NuxtLink>
          <BadgeCheck
            v-if="tweet.author.verified"
            class="size-4 shrink-0 text-primary"
          />
          <span class="truncate text-[13px] text-[var(--ink-tertiary)]">
            @{{ tweet.author.username }}
          </span>
          <span class="text-xs text-[var(--ink-tertiary)]">·</span>
          <time
            :datetime="tweet.createdAt"
            :title="formattedDate"
            class="text-[13px] text-[var(--ink-tertiary)] hover:underline"
          >
            {{ relativeDate }}
          </time>
        </div>

          <div class="ml-auto flex shrink-0 items-center gap-1">
          <MotionAuthorFollow :author-id="tweet.author.id" :relation="tweet.author.relation" />
          <DropdownMenu>
            <DropdownMenuTrigger as-child>
              <Button
                ref="menuButton"
                variant="ghost"
                size="icon"
                class="-mr-2 -mt-1 size-8 shrink-0 rounded-md text-muted-foreground opacity-75 transition-opacity hover:bg-accent hover:text-foreground hover:opacity-100"
                :aria-label="t('common.more')"
                @click.stop
              >
                <MoreHorizontal class="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" class="w-52 rounded-lg p-1">
              <DropdownMenuItem
                v-if="!localIsBookmarked"
                :disabled="bookmarkIntent !== undefined"
              @select="handleBookmark"
              >
                <BookmarkPlus class="mr-2 h-4 w-4" />
                <span>{{ t('post.actions.addBookmark') }}</span>
              </DropdownMenuItem>

              <DropdownMenuItem
                v-else
                :disabled="bookmarkIntent !== undefined"
              @select="handleBookmark"
              >
                <BookmarkCheck class="mr-2 h-4 w-4 text-primary" />
                <span>{{ t('post.actions.removeBookmark') }}</span>
              </DropdownMenuItem>

              <DropdownMenuSeparator />

              <DropdownMenuItem @select="navigateTo(localePath('/ai/knowledge'))">
                <BrainCircuit class="mr-2 h-4 w-4" />
                <span>{{ t('aiKnowledge.title') }}</span>
              </DropdownMenuItem>

              <DropdownMenuItem v-if="isOwnTweet && canManageProfilePin" :disabled="profilePinPending"
                @select="emit('toggle-profile-pin',tweet)">
                <component :is="pinnedOnProfile ? PinOff : Pin" class="mr-2 size-4" />
                <span>{{ t(pinnedOnProfile ? 'post.profilePin.clear' : 'post.profilePin.set') }}</span>
              </DropdownMenuItem>

              <DropdownMenuItem
                v-if="isOwnTweet"
                @select="navigateTo(localePath({ path: '/account/posts', query: { edit: String(tweet.id) } }))"
              >
                <Pencil class="mr-2 h-4 w-4" />
                <span>{{ t('post.actions.edit') }}</span>
              </DropdownMenuItem>

              <DropdownMenuItem
                v-if="isOwnTweet"
                @select="actions?.openDelete(menuButton?.$el)"
                class="text-destructive focus:text-destructive"
              >
                <Trash2 class="mr-2 h-4 w-4" />
                <span>{{ t('post.actions.delete') }}</span>
              </DropdownMenuItem>

              <DropdownMenuSeparator v-if="!isOwnTweet" />

              <DropdownMenuItem v-if="!isOwnTweet && preferenceStore.preferences.user.id > 0" :disabled="feedbackBusy"
                @select="sendRecommendationFeedback('not_interested')">
                <EyeOff class="mr-2 h-4 w-4" />
                <span>{{ t('post.feedback.notInterested') }}</span>
              </DropdownMenuItem>
              <DropdownMenuItem v-if="!isOwnTweet && preferenceStore.preferences.user.id > 0" :disabled="feedbackBusy"
                @select="sendRecommendationFeedback('show_less')">
                <ListFilter class="mr-2 h-4 w-4" />
                <span>{{ t('post.feedback.showLess') }}</span>
              </DropdownMenuItem>

              <DropdownMenuItem
                v-if="!isOwnTweet"
                @select="actions?.openReport(menuButton?.$el)"
                class="text-destructive focus:text-destructive"
              >
                <Flag class="mr-2 h-4 w-4" />
                <span>{{ t('post.actions.report') }}</span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          </div>
        </div>

      <!-- Content + Actions (indented under header in feed; full-width when focused) -->
      <div :class="focused ? 'col-span-2 row-start-2 mt-3 min-w-0' : 'col-start-2 row-start-2 min-w-0'">
        <TweetCardBody
          :tweet="tweet"
          :focused="focused"
          :show-relation-context="showRelationContext"
          :can-vote="preferenceStore.isLoggedIn"
          @select="tweetStore.setSelectedTweet($event)"
        />
        <TweetCardActions
          ref="actions"
          :tweet="tweet"
          :focused="focused"
          :formatted-date="formattedDate"
          :local-is-bookmarked="localIsBookmarked"
          :bookmark-pending="bookmarkIntent !== undefined"
          @reply="emit('reply-tweet', tweet)"
          @retweet="emit('retweet-tweet', tweet)"
          @like="emit('like-tweet', tweet, $event)"
          @bookmark="handleBookmark"
          @share="handleShare"
          @delete="emit('delete-tweet', $event)"
        >
          <template v-if="$slots['likers-stat']" #likers-stat>
            <slot name="likers-stat" />
          </template>
          <template #share-icon>
            <span class="stateful-btn-stack">
              <span class="stateful-btn-layer" :data-active="isShareCopied('share') ? 'false' : 'true'" :aria-hidden="isShareCopied('share')">
                <Share :class="focused ? 'size-5' : 'size-[17px]'" :stroke-width="1.75" />
              </span>
              <span class="stateful-btn-layer" :data-active="isShareCopied('share') ? 'true' : 'false'" :aria-hidden="!isShareCopied('share')">
                <Check class="text-emerald-500" :class="focused ? 'size-5' : 'size-[17px]'" :stroke-width="2" />
              </span>
            </span>
          </template>
        </TweetCardActions>
      </div>
    </div>
  </article>
</template>

<style scoped>
article :deep(:is(a, button):focus-visible) {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}

article :deep([data-media-url]:focus-visible) {
  outline-offset: -3px;
}

@media (prefers-reduced-motion: reduce) {
  article, article :deep(*) {
    animation: none !important;
    transition: none !important;
  }

  article :deep(.pressable:active) {
    transform: none;
  }
}
</style>
