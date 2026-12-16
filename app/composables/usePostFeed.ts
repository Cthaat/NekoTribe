/**
 * 通用分页帖子信息流容器（app/composables/usePostFeed.ts）
 * 职责：抽象时间线/个人页/书签等分页帖子列表的响应式状态与生命周期方法，
 * 通过递增请求序号防止乱序响应回写，支持即时清空失效、局部删除及原地 patch 更新。
 */
import { reactive } from 'vue';
import type { PageViewModel, PostVM } from '@/types/posts';

/** `usePostFeed` 初始化配置：日志标识、页大小及分页数据加载器 */
interface UsePostFeedOptions<T> {
  debugName?: string;
  pageSize?: number;
  loadPage: (
    page: number,
    pageSize: number
  ) => Promise<PageViewModel<T>>;
}

/** 信息流响应式状态与对外操作契约 */
export interface PostFeedState<T = PostVM> {
  page: number;
  pageSize: number;
  posts: T[];
  loading: boolean;
  error: string | null;
  total: number;
  totalPages: number;
  refresh: () => Promise<void>;
  invalidate: () => void;
  removePost: (postId: number) => void;
  patchPost: (
    postId: number,
    updater: (post: T) => T
  ) => void;
}

/** 用于控制台结构化错误日志的扁平化异常快照 */
interface SerializedFeedError {
  name?: string;
  message: string;
  statusCode?: number;
  statusMessage?: string;
  data?: unknown;
  stack?: string;
}

/** 递归将错误载荷转换为纯可序列化值 */
function toSerializable(value: unknown): unknown {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(toSerializable);
  }

  if (typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(
        ([key, item]) => [key, toSerializable(item)]
      )
    );
  }

  return String(value);
}

/** 从未知异常提取状态码、响应体与堆栈供诊断日志输出 */
function serializeFeedError(error: unknown): SerializedFeedError {
  const candidate = error as {
    name?: string;
    message?: string;
    statusCode?: number;
    statusMessage?: string;
    data?: unknown;
    response?: {
      status?: number;
      statusText?: string;
      _data?: unknown;
    };
    stack?: string;
  };

  return {
    name: candidate.name,
    message: candidate.message ?? String(error),
    statusCode:
      candidate.statusCode ?? candidate.response?.status,
    statusMessage:
      candidate.statusMessage ??
      candidate.response?.statusText,
    data: toSerializable(
      candidate.data ?? candidate.response?._data
    ),
    stack: candidate.stack
  };
}

/** 输出带信息流实例前缀的生命周期调试日志 */
function logPostFeed(
  debugName: string,
  message: string,
  payload?: Record<string, unknown>
): void {
  console.info(
    `[usePostFeed:${debugName}] ${message}`,
    payload ?? {}
  );
}

/** 创建带防乱序请求令牌与原地更新能力的分页帖子信息流状态对象 */
export function usePostFeed<T extends { id: number } = PostVM>(
  options: UsePostFeedOptions<T>
): PostFeedState<T> {
  const debugName = options.debugName ?? 'default';
  let request = 0;

  const state = reactive<PostFeedState<T>>({
    page: 1,
    pageSize: options.pageSize ?? 15,
    posts: [],
    loading: false,
    error: null,
    total: 0,
    totalPages: 1,
    /** 推进请求令牌作废所有在途拉取，并同步清空当前列表与错误状态 */
    invalidate(this: PostFeedState<T>): void {
      request++;
      this.posts = [];
      this.total = 0;
      this.totalPages = 1;
      this.loading = false;
      this.error = null;
    },
    /** 按当前 page / pageSize 拉取一页数据；仅当返回时仍为最新请求才更新列表与分页总数 */
    async refresh(this: PostFeedState<T>): Promise<void> {
      const current = ++request;
      this.loading = true;
      this.error = null;

      logPostFeed(debugName, 'refresh:start', {
        page: this.page,
        pageSize: this.pageSize
      });

      try {
        const result = await options.loadPage(
          this.page,
          this.pageSize
        );
        if (current !== request) return;
        this.posts = result.items;
        this.total = result.total;
        this.totalPages = Math.max(
          1,
          Math.ceil(this.total / this.pageSize)
        );

        logPostFeed(debugName, 'refresh:success', {
          itemCount: result.items.length,
          total: result.total,
          page: result.page,
          pageSize: result.pageSize,
          hasNext: result.hasNext,
          firstIds: result.items
            .slice(0, 5)
            .map(post => post.id)
        });
      } catch (caught) {
        if (current !== request) return;
        const errorDetails = serializeFeedError(caught);
        const message =
          errorDetails.message || '加载推文失败';
        this.error = message;
        this.posts = [];
        this.total = 0;
        this.totalPages = 1;

        console.error(
          `[usePostFeed:${debugName}] refresh:error`,
          errorDetails
        );
      } finally {
        if (current === request) this.loading = false;
      }
    },
    /** 从本地列表中移除指定帖子并同步修正总数与总页数（用于删除后的即时反馈） */
    removePost(this: PostFeedState<T>, postId: number): void {
      this.posts = this.posts.filter(
        post => post.id !== postId
      );
      this.total = Math.max(this.total - 1, 0);
      this.totalPages = Math.max(
        1,
        Math.ceil(this.total / this.pageSize)
      );
      logPostFeed(debugName, 'remove', {
        postId,
        remaining: this.posts.length
      });
    },
    /** 按帖子 ID 原地应用更新器函数（用于点赞、收藏、转发等乐观/确认态回写） */
    patchPost(
      this: PostFeedState<T>,
      postId: number,
      updater: (post: T) => T
    ): void {
      const index = this.posts.findIndex(
        post => post.id === postId
      );
      if (index === -1) {
        console.warn(
          `[usePostFeed:${debugName}] patch:missing-post`,
          { postId }
        );
        return;
      }

      const currentPost = this.posts[index];
      if (!currentPost) return;
      this.posts[index] = updater(currentPost);
      logPostFeed(debugName, 'patch', { postId });
    }
  });

  return state as PostFeedState<T>;
}
