<!--
  帖子列表容器（TweetList）：基于 `TransitionGroup` 渲染 `TweetCard` 列表，
  负责透传主页置顶状态、关联上下文开关及键盘导航配置，并将每张卡片的删除/回复/转发/点赞/收藏/置顶事件向上冒泡给页面层。
-->
<script setup lang="ts">
import TweetCard from '@/components/TweetCard.vue';
import type { PostVM } from '@/types/posts';

// 接收帖子流数据以及主页置顶、关联上下文与键盘导航透传属性
const props = withDefaults(
  defineProps<{
    tweets: PostVM[];
    showRelationContext?: boolean;
    pinnedPostId?: number;
    canManageProfilePin?: boolean;
    profilePinPending?: boolean;
    keyboardNavigation?: boolean;
  }>(),
  {
    showRelationContext: true
  }
);

// 向上游时间线/主页透传单条帖子的交互操作事件
const emit = defineEmits([
  'delete-tweet',
  'reply-tweet',
  'retweet-tweet',
  'like-tweet',
  'bookmark-tweet',
  'toggle-profile-pin'
]);

function handleDeleteTweet(tweetId: number) {
  emit('delete-tweet', tweetId);
}

function handleReplyTweet(tweet: PostVM) {
  emit('reply-tweet', tweet);
}

function handleRetweetTweet(tweet: PostVM) {
  emit('retweet-tweet', tweet);
}

function handleLikeTweet(
  tweet: PostVM,
  action: 'like' | 'unlike'
) {
  emit('like-tweet', tweet, action);
}

/** 转发收藏切换事件，并透传 `settle` 回调供父级异步结束后回写卡片状态 */
function handleBookmarkTweet(
  tweet: PostVM,
  action: 'mark' | 'unmark', settle: (saved?: boolean) => void
) {
  emit('bookmark-tweet', tweet, action, settle);
}
</script>

<template>
  <TransitionGroup name="w3-list" tag="div" class="relative mx-3 space-y-3 py-2 sm:mx-0">
    <div v-for="tweet in props.tweets" :key="tweet.id">
      <TweetCard
        @delete-tweet="handleDeleteTweet"
        @reply-tweet="handleReplyTweet"
        @retweet-tweet="handleRetweetTweet"
        @like-tweet="handleLikeTweet"
        @bookmark-tweet="handleBookmarkTweet"
        @toggle-profile-pin="emit('toggle-profile-pin',$event)"
        :tweet="tweet"
        :show-relation-context="showRelationContext"
        :pinned-on-profile="tweet.id === pinnedPostId"
        :can-manage-profile-pin="canManageProfilePin"
        :profile-pin-pending="profilePinPending"
        :keyboard-navigation="keyboardNavigation"
      />
    </div>
  </TransitionGroup>
</template>



