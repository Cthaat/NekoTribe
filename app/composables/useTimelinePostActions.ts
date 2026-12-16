/**
 * 时间线帖子交互操作集合（app/composables/useTimelinePostActions.ts）
 * 职责：封装信息流中帖子的删除、跳转回复、转发弹窗管理、乐观转发与失败回滚、点赞及收藏操作；
 * 每次异步请求都绑定调用方提供的 `scope()` 快照键（如当前标签或账号），防止切页/切号后过期回调
 * 误改新列表或弹出错误提示。
 */
import { beginRepost } from '@/utils/optimistic-repost';
import { shallowRef, ref, watch } from 'vue';
import { toast } from 'vue-sonner';
import type { PostVM } from '@/types/posts';
import type { PostFeedState } from '@/composables/usePostFeed';
import {
  v2BookmarkPost, v2CreateRetweet, UnconfirmedRetweetError, v2DeletePost,
  v2LikePost, v2UnlikePost, v2UnbookmarkPost,
} from '@/services/posts';

/**
 * 为指定 `PostFeedState` 绑定全套帖子互动处理器与转发弹窗状态。
 *
 * @param feed 目标信息流状态容器（用于原地 removePost / patchPost / refresh）
 * @param scope 返回当前视图归属标识的 getter，变化时自动关闭弹窗并丢弃过期异步反馈
 */
export function useTimelinePostActions(feed: PostFeedState, scope: () => string) {
  const { t } = useAppLocale();
  const localePath = useLocalePath();
  const isRetweetModalOpen = ref(false);
  const selectedTweetForRetweet = shallowRef<PostVM | null>(null);
  const isSubmittingRetweet = ref(false);
  // 视图作用域切换时同步重置转发弹窗与提交锁，避免跨上下文误发
  watch(scope, () => {
    isRetweetModalOpen.value = false;
    selectedTweetForRetweet.value = null;
    isSubmittingRetweet.value = false;
  }, { flush: 'sync' });

  /** 删除指定帖子并在作用域未变时即时从信息流中移除 */
  async function handleDeleteTweet(tweetId: number) {
    const current = scope();
    try {
      await v2DeletePost(tweetId);
      if (current !== scope()) return;
      toast.success(t('post.feedback.deleted'));
      feed.removePost(tweetId);
    } catch (error) {
      if (current !== scope()) return;
      toast.error(t('post.feedback.deleteFailed'), {
        description: error instanceof Error ? error.message : t('common.unknownError'),
      });
    }
  }

  /** 跳转至帖子详情页并携带 reply=1 自动聚焦回复输入框 */
  function handleReplyTweet(tweet: PostVM) {
    return navigateTo(localePath(`/tweet/${tweet.id}?reply=1`), { replace: true });
  }

  /** 打开指定帖子的转发/引用弹窗 */
  function handleRetweetTweet(tweet: PostVM) {
    selectedTweetForRetweet.value = tweet;
    isRetweetModalOpen.value = true;
  }

  /** 提交转发：先执行乐观计数更新并保留回滚函数，成功后刷新列表，失败或未确认时回滚并提示 */
  async function handleSubmitRetweet({ content, originalTweetId }: { content: string; originalTweetId: number }) {
    const current = scope();
    if (isSubmittingRetweet.value) return;
    isSubmittingRetweet.value = true;
    const rollback = beginRepost(originalTweetId, (id, change) => feed.patchPost(id, change));
    try {
      await v2CreateRetweet(originalTweetId, { content, visibility: 'public' });
      if (current !== scope()) return;
      toast.success(t('post.feedback.retweeted'));
      await feed.refresh();
    } catch (error) {
      if (current !== scope()) return;
      rollback();
      const message = error instanceof UnconfirmedRetweetError ? t('post.feedback.retweetUnconfirmed') :
        error instanceof Error ? error.message : t('post.feedback.retweetFailed');
      toast.error(message);
    } finally {
      if (current === scope()) {
        isSubmittingRetweet.value = false;
        isRetweetModalOpen.value = false;
      }
    }
  }

  /** 点赞或取消点赞，按服务端返回结果原地回写帖子点赞态与点赞数 */
  async function handleLikeTweet(tweet: PostVM, action: 'like' | 'unlike') {
    const current = scope();
    try {
      const result = await (action === 'like' ? v2LikePost(tweet.id) : v2UnlikePost(tweet.id));
      if (current !== scope()) return;
      feed.patchPost(tweet.id, post => ({
        ...post, viewer: { ...post.viewer, hasLiked: result.isLiked },
        counts: { ...post.counts, likes: result.likesCount },
      }));
    } catch {
      if (current === scope()) toast.error(t('common.operationFailed'));
    }
  }

  /** 收藏或取消收藏，通过可选 `settle` 回调通知触发组件同步最终保存态或解除加载锁 */
  async function handleBookmarkTweet(tweet: PostVM, action: 'mark' | 'unmark', settle?: (saved?: boolean) => void) {
    const current = scope();
    try {
      const result = await (action === 'mark' ? v2BookmarkPost(tweet.id) : v2UnbookmarkPost(tweet.id));
      if (current !== scope()) return settle?.();
      feed.patchPost(tweet.id, post => ({ ...post, viewer: { ...post.viewer, hasBookmarked: result.isBookmarked } }));
      settle?.(result.isBookmarked);
    } catch {
      settle?.();
      if (current === scope()) toast.error(t('common.operationFailed'));
    }
  }

  return {
    isRetweetModalOpen, selectedTweetForRetweet, isSubmittingRetweet, handleDeleteTweet, handleReplyTweet,
    handleRetweetTweet, handleSubmitRetweet, handleLikeTweet, handleBookmarkTweet,
  };
}
