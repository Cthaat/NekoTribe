<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import {
  v2GetPost,
  type PostVM
} from '@/services';
import UserAvatar from '@/components/UserAvatar.vue';
import Lightbox from '@/components/Lightbox.vue';
import PrivateMediaDownload from '@/components/PrivateMediaDownload.vue';
import B13MediaPreviewImage from '@/components/b13/B13MediaPreviewImage.vue';
import { selectB13MediaPreviewUrl } from '@/utils/b13-media-multipart';
import { Hash, MapPin, MessageCircle, MessageSquareQuote, PlayCircle, Repeat } from 'lucide-vue-next';
import TweetContent from '@/components/TweetContent.vue';
import PostPollPanel from '@/components/PostPollPanel.vue';
import PostMarkdown from '@/components/PostMarkdown.vue';

const props = defineProps<{
  tweet: PostVM;
  focused: boolean;
  showRelationContext: boolean;
  canVote: boolean;
}>();
const emit = defineEmits<{ select: [tweet: PostVM] }>();
const { t } = useAppLocale();
const b13MediaEnabled = computed(
  () => useRuntimeConfig().public?.b13MediaMultipartEnabled === true
);

const localePath = useLocalePath();
const gallery = useMediaGallery();

const mediaItems = computed(() => {
  return props.tweet.media.filter(media => media.privateFileName === undefined).map(media => {
    return {
      type: media.type,
      originalUrl: media.originalUrl,
      thumbnailUrl: media.thumbnailUrl,
      altText: media.altText,
      description: media.description,
      blurhash: media.blurhash,
      variants: media.variants
    };
  });
});
const privateAttachments = computed(() => props.tweet.media.filter(media => media.privateFileName !== undefined));

const visibleTags = computed(() =>
  props.tweet.tags
    .map(tag => tag.trim().replace(/^#/, ''))
    .filter(Boolean)
);

const visibleLocation = computed(() =>
  props.tweet.location.trim()
);

const hasPostLabels = computed(
  () =>
    visibleTags.value.length > 0 ||
    visibleLocation.value.length > 0
);

const isLongPlainText = computed(() => {
  if (props.tweet.markdown) return false;
  const content = props.tweet.content || '';
  return content.length > 320 || content.split('\n').length > 8;
});
const isTextExpanded = ref(false);

function searchPosts(query: string) {
  const normalized = query.trim();
  if (!normalized) return;
  if (normalized.startsWith('#')) {
    const tag = normalized.slice(1).trim();
    if (!tag) return;
    void navigateTo(localePath(`/tags/${encodeURIComponent(tag)}`));
    return;
  }
  void navigateTo(
    localePath(
      `/tweet/search/${encodeURIComponent(normalized)}`
    )
  );
}

type RelatedTweetKind = 'reply' | 'quote' | 'repost';

const relatedTweetKind = computed<RelatedTweetKind | null>(() => {
  if (props.tweet.replyToPostId) return 'reply';
  if (props.tweet.quotedPostId) return 'quote';
  if (props.tweet.repostOfPostId) return 'repost';
  return null;
});

const relatedTweetId = computed(() => {
  if (!props.showRelationContext) return null;

  if (relatedTweetKind.value === 'reply') {
    return props.tweet.replyToPostId;
  }
  if (relatedTweetKind.value === 'quote') {
    return props.tweet.quotedPostId;
  }
  if (relatedTweetKind.value === 'repost') {
    return props.tweet.repostOfPostId;
  }
  return null;
});

const relatedTweetIcon = computed(() => {
  if (relatedTweetKind.value === 'reply') return MessageCircle;
  if (relatedTweetKind.value === 'quote') {
    return MessageSquareQuote;
  }
  return Repeat;
});

const relatedTweetLabel = computed(() => {
  if (relatedTweetKind.value === 'reply') {
    return t('post.relation.replyingTo');
  }
  if (relatedTweetKind.value === 'quote') {
    return t('post.relation.quoting');
  }
  return t('post.relation.reposting');
});

const relatedTweet = ref<PostVM | null>(null);
const relatedLoading = ref(false);
const relatedError = ref<string | null>(null);

async function fetchRelatedTweet() {
  const postId = relatedTweetId.value;
  if (!postId) {
    relatedTweet.value = null;
    relatedLoading.value = false;
    relatedError.value = null;
    return;
  }

  relatedLoading.value = true;
  relatedError.value = null;
  try {
    const result = await v2GetPost(postId);
    if (relatedTweetId.value === postId) {
      relatedTweet.value = result;
    }
  } catch (e) {
    if (relatedTweetId.value !== postId) return;
    relatedError.value =
      e instanceof Error
        ? e.message
        : t('post.relation.loadFailed');
    relatedTweet.value = null;
  } finally {
    if (relatedTweetId.value === postId) {
      relatedLoading.value = false;
    }
  }
}

watch(
  () => [
    props.tweet.postType,
    props.tweet.replyToPostId,
    props.tweet.quotedPostId,
    props.tweet.repostOfPostId
  ],
  () => fetchRelatedTweet(),
  { immediate: true }
);

const relatedAuthorHandle = computed(() => {
  return relatedTweet.value?.author.username
    ? `@${relatedTweet.value.author.username}`
    : '';
});

const relatedExcerpt = computed(() => {
  const text: string = relatedTweet.value?.content || '';
  const compact = text.replace(/\n+/g, ' ').trim();
  const max = 120;
  return compact.length > max
    ? compact.slice(0, max) + '...'
    : compact;
});
</script>

<template>
  <!-- Relation context (Reply / Quote / Repost) -->
  <div
    v-if="relatedTweetId"
    class="mt-1.5 space-y-2" :aria-busy="relatedLoading"
  >
    <div class="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
      <component :is="relatedTweetIcon" class="size-3.5" />
      <template v-if="relatedTweet && !relatedLoading">
        <span>{{ relatedTweetLabel }}</span>
        <NuxtLink
          :to="localePath(`/user/${relatedTweet.author.id}/profile`)"
          @click.stop
          class="font-medium text-foreground hover:underline"
        >
          {{ relatedAuthorHandle || t('post.relation.unknownUserHandle') }}
        </NuxtLink>
        <span>·</span>
        <NuxtLink
          :to="localePath(`/tweet/${relatedTweet.id}`)"
          @click.stop
          class="text-primary hover:underline"
        >
          {{ t('post.relation.viewOriginal') }}
        </NuxtLink>
      </template>
      <template v-else-if="relatedLoading">
        <span>{{ t('post.relation.loadingOriginal') }}</span>
      </template>
      <template v-else>
        <span>{{ relatedTweetLabel }}</span>
        <NuxtLink
          :to="localePath(`/tweet/${relatedTweetId}`)"
          @click.stop
          class="text-primary hover:underline"
        >
          {{ t('post.relation.viewOriginal') }}
        </NuxtLink>
      </template>
    </div>

    <NuxtLink
      v-if="relatedTweet && !relatedLoading"
      :to="localePath(`/tweet/${relatedTweet.id}`)"
      class="bento-tile mt-2 block p-3 transition-colors hover:bg-accent/70"
      @click.stop="emit('select', relatedTweet)"
    >
      <div class="mb-1 flex min-w-0 items-center gap-2 text-sm">
        <UserAvatar
          :src="relatedTweet.author.avatarUrl"
          :name="relatedTweet.author.name || relatedTweet.author.username"
          :username="relatedTweet.author.username"
          :seed="relatedTweet.author.id"
          size="xs"
        />
        <span class="truncate font-semibold">
          {{ relatedTweet.author.name || t('post.relation.unknownUser') }}
        </span>
        <span class="truncate text-xs text-[var(--ink-tertiary)]">
          {{ relatedAuthorHandle || t('post.relation.unknownUserHandle') }}
        </span>
      </div>
      <p class="text-sm leading-[1.6] text-foreground/85">
        {{ relatedExcerpt || t('post.relation.emptyContent') }}
      </p>
    </NuxtLink>

    <div
      v-else-if="relatedError && !relatedLoading"
      class="bento-tile mt-2 p-3 text-xs text-muted-foreground"
    >
      {{ t('post.relation.originalUnavailable') }}
      <NuxtLink
        :to="localePath(`/tweet/${relatedTweetId}`)"
        @click.stop
        class="text-primary hover:underline"
      >
        {{ t('post.relation.tryOpenOriginal') }}
      </NuxtLink>
    </div>
  </div>

  <!-- Body -->
  <div
    class="text-foreground"
    :class="focused ? 'text-[17px] leading-[1.65]' : 'mt-1.5 text-[15.5px] leading-[1.62]'"
  >
    <PostMarkdown v-if="tweet.markdown" :source="tweet.markdown" />
    <div v-else :class="!focused && isLongPlainText && !isTextExpanded ? 'line-clamp-8' : ''">
      <TweetContent :content="tweet.content" />
    </div>
    <button
      v-if="!focused && isLongPlainText"
      type="button"
      class="mt-1 text-xs font-semibold text-primary hover:underline"
      :aria-expanded="isTextExpanded"
      @click.stop="isTextExpanded = !isTextExpanded"
    >
      {{ t(isTextExpanded ? 'post.actionsExtra.showLess' : 'post.actionsExtra.showMore') }}
    </button>
  </div>

  <LinkPreviewCard :text="tweet.content" :markdown="tweet.markdown" />
  <PostPollPanel v-if="tweet.poll" :key="tweet.poll.poll_id" :poll="tweet.poll" :post-id="tweet.id"
    :can-vote="canVote" />

  <div
    v-if="hasPostLabels"
    class="mt-2.5 flex flex-wrap gap-1.5"
  >
    <button
      v-if="visibleLocation"
      type="button"
      class="inline-flex h-6 items-center gap-1 rounded-[6px] bg-secondary px-2 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      @click.stop="searchPosts(visibleLocation)"
    >
      <MapPin class="h-3 w-3" />
      <span class="max-w-[12rem] truncate">{{ visibleLocation }}</span>
    </button>
    <button
      v-for="tag in visibleTags"
      :key="`tag-${tweet.id}-${tag}`"
      type="button"
      class="inline-flex h-6 items-center gap-1 rounded-[6px] bg-[var(--primary-soft)] px-2 text-xs font-medium text-primary transition-colors hover:opacity-85"
      @click.stop="searchPosts(`#${tag}`)"
    >
      <Hash class="h-3 w-3" />
      <span>{{ tag }}</span>
    </button>
  </div>

  <!-- 媒体展示区 -->
  <div v-if="privateAttachments.length" class="mt-2.5 flex flex-wrap gap-2">
    <PrivateMediaDownload
      v-for="item in privateAttachments"
      :key="item.id"
      :media-id="item.id"
      :file-name="item.privateFileName ?? ''"
    />
  </div>
  <div
    v-if="mediaItems.length > 0"
    class="mt-3 overflow-hidden rounded-lg border border-border/70 bg-muted/30"
  >
    <div
      class="grid gap-[3px] bg-background"
      :class="{
        'grid-cols-1': mediaItems.length === 1,
        'grid-cols-2': mediaItems.length >= 2,
        'h-72 sm:h-80': mediaItems.length === 2 || mediaItems.length === 3,
        'grid-rows-2 h-72 sm:h-80': mediaItems.length >= 4
      }"
    >
      <button type="button"
        v-for="(item, index) in mediaItems.slice(0, 4)"
        :key="item.originalUrl"
        class="focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring group/media relative cursor-pointer overflow-hidden bg-muted/30"
        :class="{
          'flex w-full items-center justify-center': mediaItems.length === 1,
          'row-span-2': mediaItems.length === 3 && index === 0
        }"
        :aria-label="item.altText || item.description || t('post.media.thumbnailAlt')"
        aria-haspopup="dialog"
        :data-media-url="item.originalUrl"
        @click.stop="gallery.show(index, $event)"
      >
        <B13MediaPreviewImage
          v-if="b13MediaEnabled && item.type === 'image'"
          :src="selectB13MediaPreviewUrl(item, mediaItems.length === 1 ? 'medium' : 'thumb', true)"
          :blurhash="item.blurhash"
          :alt="item.altText || t('post.media.thumbnailAlt')"
          :img-class="mediaItems.length === 1
            ? 'block max-h-[540px] w-full object-contain transition-transform duration-300 ease-out motion-safe:group-hover/media:scale-[1.01]'
            : 'h-full w-full object-cover transition-transform duration-300 ease-out motion-safe:group-hover/media:scale-[1.03]'"
        />
        <img
          v-else
          :src="item.thumbnailUrl"
          :class="mediaItems.length === 1
            ? 'block max-h-[540px] w-full object-contain transition-transform duration-300 ease-out motion-safe:group-hover/media:scale-[1.01]'
            : 'h-full w-full object-cover transition-transform duration-300 ease-out motion-safe:group-hover/media:scale-[1.03]'"
          :alt="item.altText || t('post.media.thumbnailAlt')"
        />

        <div
          v-if="item.type === 'video'"
          class="absolute inset-0 flex items-center justify-center bg-black/30 transition-colors group-hover/media:bg-black/40"
        >
          <PlayCircle class="h-12 w-12 text-white/90 drop-shadow-lg" />
        </div>

        <div
          v-if="mediaItems.length > 4 && index === 3"
          class="absolute inset-0 flex items-center justify-center bg-black/60"
        >
          <span class="text-2xl font-semibold text-white">
            +{{ mediaItems.length - 4 }}
          </span>
        </div>
      </button>
    </div>
  </div>

  <Lightbox
    v-if="mediaItems.length > 0"
    v-model:open="gallery.open" :start-index="gallery.startIndex" :origin-rect="gallery.originRect"
    :items="mediaItems"
  />
</template>

<style scoped>
.grid-rows-2 {
  grid-template-rows: repeat(2, minmax(0, 1fr));
}
</style>
