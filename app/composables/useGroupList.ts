/**
 * 群组列表分页与统计状态控制器（app/composables/useGroupList.ts）
 * 职责：统一管理“发现 / 我的 / 热门”三种模式下的群组分页加载、统计摘要计算及增删改操作
 * （创建、加入、退出、局部更新），并通过递增请求序号与认证队列修订号防止跨会话响应污染。
 */
import {
  buildGroupStats,
  countJoinedGroups,
  createGroup,
  joinGroup,
  leaveGroup,
  listDiscoverGroups,
  listJoinedGroups,
  listPopularGroups
} from '@/services/groups';
import { authQueueFor } from '@/services/auth-request-queue';
import type { MaybeRef, Ref, ShallowRef } from 'vue';
import { onScopeDispose, toValue } from 'vue';
import type {
  CreateGroupData,
  Group,
  GroupFiltersData,
  GroupStatsData
} from '@/types/groups';

/** 群组列表查询模式：发现、已加入、热门 */
type GroupListMode = 'discover' | 'mine' | 'popular';

/** `useGroupList` 入参配置：模式、筛选条件 Ref 与每页条数 */
interface UseGroupListOptions {
  mode: MaybeRef<GroupListMode>;
  filters: Ref<GroupFiltersData>;
  pageSize?: number;
}

/** `useGroupList` 对外暴露的分页列表、统计信息与变更方法 */
interface UseGroupListReturn {
  page: Ref<number>;
  pageSize: Ref<number>;
  groups: ShallowRef<Group[]>;
  loading: Ref<boolean>;
  error: Ref<string | null>;
  total: Ref<number>;
  hasNext: Ref<boolean>;
  stats: Ref<GroupStatsData>;
  refresh: () => Promise<void>;
  loadMore: () => Promise<void>;
  create: (data: CreateGroupData) => Promise<Group>;
  join: (groupId: number) => Promise<string>;
  leave: (groupId: number) => Promise<void>;
  patchGroup: (
    groupId: number,
    updater: (group: Group) => Group
  ) => void;
}

/** 生成清零后的默认群组统计对象 */
function defaultStats(): GroupStatsData {
  return {
    totalGroups: 0,
    myGroups: 0,
    pendingInvites: 0,
    todayPosts: 0,
    activeMembers: 0,
    newMembers: 0
  };
}

/** 创建支持多模式切换、分页追加与身份隔离的群组列表控制器 */
export function useGroupList(
  options: UseGroupListOptions
): UseGroupListReturn {
  const app = useNuxtApp();
  const auth = authQueueFor(app);
  const page = ref(1);
  const pageSize = ref(options.pageSize ?? 12);
  const groups = shallowRef<Group[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  const total = ref(0);
  const hasNext = ref(false);
  const stats = ref<GroupStatsData>(defaultStats());
  // request 用于丢弃乱序返回；currentSession 校验作用域未销毁且认证会话未切换
  let request = 0;
  let disposed = false;
  const currentSession = (revision: number) =>
    !disposed && auth.revision === revision && !auth.isIdentityChanging;
  // 认证身份变更时立刻推进请求令牌并重置列表与统计，避免展示旧账号数据
  const unsubscribe = auth.subscribe(() => {
    request++;
    page.value = 1;
    groups.value = [];
    total.value = 0;
    loading.value = false;
    error.value = null;
    hasNext.value = false;
    stats.value = defaultStats();
  });
  onScopeDispose(() => {
    disposed = true;
    request++;
    unsubscribe();
  });

  /** 按当前模式拉取指定页群组，并在非 popular 模式下补充计算已加入数量与汇总统计 */
  async function loadPage(
    nextPage: number,
    append: boolean
  ): Promise<void> {
    const revision = auth.revision;
    if (!currentSession(revision)) return;
    const current = ++request;
    loading.value = true;
    error.value = null;

    try {
      const mode = toValue(options.mode);
      const result =
        mode === 'popular'
          ? await listPopularGroups()
          : mode === 'mine'
          ? await listJoinedGroups(
              options.filters.value,
              nextPage,
              pageSize.value
            )
          : await listDiscoverGroups(
              options.filters.value,
              nextPage,
              pageSize.value
            );

      // 仅最新一次请求可回写状态；popular 模式不依赖个人统计摘要，直接返回
      if (request !== current) return;
      page.value = nextPage;
      groups.value = append
        ? [...groups.value, ...result.groups]
        : result.groups;
      total.value = result.total;
      hasNext.value = result.hasNext;

      if (mode === 'popular') return;

      // “发现”模式需额外查询个人已加入群组总数以构造完整统计面板
      const joinedCount =
        mode === 'mine'
          ? result.total
          : await app.runWithContext(() => countJoinedGroups());
      if (request !== current) return;
      stats.value = buildGroupStats(
        groups.value,
        result.total,
        joinedCount
      );
    } catch (caught) {
      if (request !== current) return;
      error.value =
        caught instanceof Error
          ? caught.message
          : '加载群组失败';
      if (!append) {
        groups.value = [];
        total.value = 0;
        hasNext.value = false;
        stats.value = defaultStats();
      }
    } finally {
      if (request === current) loading.value = false;
    }
  }

  /** 重置到第一页并重新加载 */
  async function refresh(): Promise<void> {
    await loadPage(1, false);
  }

  /** 追加加载下一页（正在加载或无更多数据时直接跳过） */
  async function loadMore(): Promise<void> {
    if (loading.value || !hasNext.value) return;
    await loadPage(page.value + 1, true);
  }

  /** 按群组 ID 对当前已加载列表执行不可变局部更新 */
  function patchGroup(
    groupId: number,
    updater: (group: Group) => Group
  ): void {
    groups.value = groups.value.map(group =>
      group.id === groupId ? updater(group) : group
    );
  }

  /** 创建新群组：popular 模式重新拉取榜单，其余模式直接前插列表并增量更新计数 */
  async function create(data: CreateGroupData): Promise<Group> {
    const revision = auth.revision;
    const group = await createGroup(data);
    if (!currentSession(revision)) return group;
    if (toValue(options.mode) === 'popular') {
      await app.runWithContext(refresh);
      return group;
    }
    groups.value = [group, ...groups.value];
    total.value += 1;
    stats.value = {
      ...stats.value,
      totalGroups: stats.value.totalGroups + 1,
      myGroups: stats.value.myGroups + 1
    };
    return group;
  }

  /** 加入指定群组，完成后在会话未切换的前提下刷新列表 */
  async function join(groupId: number): Promise<string> {
    const revision = auth.revision;
    if (!currentSession(revision)) throw Error('GROUP_SESSION_CHANGED');
    const status = await joinGroup(groupId);
    if (currentSession(revision)) await app.runWithContext(refresh);
    return status;
  }

  /** 退出指定群组，完成后在会话未切换的前提下刷新列表 */
  async function leave(groupId: number): Promise<void> {
    const revision = auth.revision;
    if (!currentSession(revision)) throw Error('GROUP_SESSION_CHANGED');
    await leaveGroup(groupId);
    if (currentSession(revision)) await app.runWithContext(refresh);
  }

  return {
    page,
    pageSize,
    groups,
    loading,
    error,
    total,
    hasNext,
    stats,
    refresh,
    loadMore,
    create,
    join,
    leave,
    patchGroup
  };
}
