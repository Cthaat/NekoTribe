/**
 * 群组详情抽屉状态控制器（app/composables/useGroupDetail.ts）
 * 职责：管理群组详情面板的开关、元数据、成员与帖子加载流程（支持按实体或 slug 打开），
 * 通过递增请求序号与认证队列修订号双重防竞态，在账号身份切换或作用域销毁时自动关闭清空，
 * 并封装邀请链接生成与剪贴板写入。
 */
import {
  createGroupInvite,
  getGroup,
  getGroupBySlug,
  loadGroupDetail
} from '@/services/groups';
import { authQueueFor } from '@/services/auth-request-queue';
import { onScopeDispose } from 'vue';
import type { Ref, ShallowRef } from 'vue';
import type {
  Group,
  GroupMember,
  GroupPost
} from '@/types/groups';

/** `useGroupDetail` 对外暴露的群组详情响应式状态与交互动作 */
interface UseGroupDetailReturn {
  open: Ref<boolean>;
  selectedGroup: Ref<Group | null>;
  members: ShallowRef<GroupMember[]>;
  posts: ShallowRef<GroupPost[]>;
  loading: Ref<boolean>;
  error: Ref<string | null>;
  openGroup: (group: Group) => Promise<void>;
  openGroupBySlug: (slug: string) => Promise<void>;
  refresh: () => Promise<void>;
  createInvite: (
    groupId: number
  ) => Promise<string | null>;
  close: () => void;
}

/** 创建带身份切换隔离与竞态防护的群组详情视图控制器 */
export function useGroupDetail(): UseGroupDetailReturn {
  const app = useNuxtApp();
  const auth = authQueueFor(app);
  const open = ref(false);
  const selectedGroup = ref<Group | null>(null);
  const members = shallowRef<GroupMember[]>([]);
  const posts = shallowRef<GroupPost[]>([]);
  const loading = ref(false);
  const error = ref<string | null>(null);
  // request 递增令牌用于丢弃过期响应；lookup 记录当前打开目标（群组 ID 或 slug）
  let request = 0;
  let lookup: number | string | null = null;
  // 认证状态变更（如登出或切换账号）立即关闭并清空当前详情，防止跨账号数据残留
  const unsubscribe = auth.subscribe(close);
  onScopeDispose(() => {
    unsubscribe();
    close();
  });

  /** 以已有群组对象打开详情面板并触发完整详情（成员与帖子）拉取 */
  async function openGroup(group: Group): Promise<void> {
    if (auth.isIdentityChanging) return;
    lookup = group.id;
    selectedGroup.value = group;
    open.value = true;
    await refresh();
  }

  /** 通过 URL slug 打开群组详情面板并从服务端解析群组实体及详情 */
  async function openGroupBySlug(slug: string): Promise<void> {
    if (!slug || auth.isIdentityChanging) return;
    lookup = slug;
    selectedGroup.value = null;
    open.value = true;
    await refresh();
  }

  /** 分两阶段刷新群组基础信息与成员/帖子列表，每次异步返回后均校验请求令牌与认证版本 */
  async function refresh(): Promise<void> {
    const target = lookup;
    if (!open.value || target === null || auth.isIdentityChanging) return;
    const current = ++request;
    const revision = auth.revision;
    // 校验当前请求仍为最新、认证版本未变、面板仍打开且目标未被切换
    const isCurrent = () => current === request && revision === auth.revision &&
      open.value && lookup === target;
    loading.value = true;
    error.value = null;
    members.value = [];
    posts.value = [];

    try {
      const group = await app.runWithContext(() =>
        typeof target === 'number' ? getGroup(target) : getGroupBySlug(target)
      );
      if (!isCurrent()) return;
      selectedGroup.value = group;
      const result = await app.runWithContext(() => loadGroupDetail(group));
      if (!isCurrent()) return;
      members.value = result.members;
      posts.value = result.posts;
    } catch (caught) {
      if (!isCurrent()) return;
      selectedGroup.value = null;
      error.value =
        caught instanceof Error
          ? caught.message
          : '加载群组详情失败';
      members.value = [];
      posts.value = [];
    } finally {
      if (isCurrent()) loading.value = false;
    }
  }

  /** 为指定群组创建邀请链接，并在浏览器剪贴板可用时自动复制 */
  async function createInvite(
    groupId: number
  ): Promise<string | null> {
    const inviteUrl = await createGroupInvite(groupId);
    if (
      inviteUrl &&
      typeof navigator !== 'undefined' &&
      navigator.clipboard
    ) {
      await navigator.clipboard.writeText(inviteUrl);
    }
    return inviteUrl;
  }

  /** 关闭详情面板并推进请求令牌以作废所有在途拉取 */
  function close(): void {
    request++;
    lookup = null;
    open.value = false;
    selectedGroup.value = null;
    members.value = [];
    posts.value = [];
    error.value = null;
    loading.value = false;
  }

  return {
    open,
    selectedGroup,
    members,
    posts,
    loading,
    error,
    openGroup,
    openGroupBySlug,
    refresh,
    createInvite,
    close
  };
}
