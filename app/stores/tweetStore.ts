/**
 * 推文跨页跳转临时状态 Store（Pinia）。
 *
 * 职责与核心流程：
 * - 在用户从时间线/列表卡片点击进入帖子详情页前暂存已加载的 `PostVM` 对象，
 *   供详情页实现首屏即时渲染并避免二次白屏闪烁；
 * - 详情页消费完成后需调用 `clearSelectedTweet` 及时释放引用，防止陈旧数据串页。
 */
import { defineStore } from 'pinia';
import type { PostVM } from '@/types/posts';

/** 推文跨路由临时传参 Store，仅驻留内存不做持久化。 */
export const useTweetStore = defineStore('tweet', {
  state: () => ({
    // 用于在页面跳转时临时存储的推文对象
    selectedTweet: null as PostVM | null
  }),
  actions: {
    /**
     * 在导航前设置要传递的推文数据
     * @param tweet 要传递的推文对象
     */
    setSelectedTweet(tweet: PostVM) {
      this.selectedTweet = tweet;
    },

    /**
     * 在详情页使用后清除数据，避免内存泄漏或数据污染
     */
    clearSelectedTweet() {
      this.selectedTweet = null;
    }
  }
});


