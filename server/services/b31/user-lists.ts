/**
 * B3.1 用户自定义列表（User Lists）及列表时间线服务：
 * 管理用户的公开/私密列表、成员增删（内置双向拉黑校验与数量配额）以及基于列表成员聚合的帖子时间线。
 */
import { b31NotFound, b31Unprocessable } from './errors';
import type { ThreadPostRecord } from './post-threads';

/** 单个用户最多允许创建的列表数。 */
export const MAX_LISTS_PER_USER = 20;
/** 单个列表最多允许加入的成员数。 */
export const MAX_MEMBERS_PER_LIST = 200;

/** 对外返回的用户列表元数据摘要。 */
export interface UserListRecord {
  id: number;
  ownerId: number;
  name: string;
  description: string;
  visibility: 'public' | 'private';
  memberCount: number;
  createdAt: string;
  updatedAt: string;
}

/** 双向屏蔽关系判定器接口，用于在加入成员与拉取时间线时过滤已屏蔽对象。 */
export interface ListBlockChecker {
  isBlockedPair?: (a: number, b: number) => boolean;
}

/** 校验并裁剪列表名称（必填，按 Unicode 码点计 1~64 字符）。 */
function validateName(raw: unknown): string {
  if (typeof raw !== 'string') b31Unprocessable('列表名称必填');
  const trimmed = raw.trim();
  const len = Array.from(trimmed).length;
  if (len < 1 || len > 64) b31Unprocessable('列表名称长度须为 1-64 字符');
  return trimmed;
}

/** 校验可选列表简介（缺失时归一为空串，最多 256 个 Unicode 字符）。 */
function validateDescription(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') b31Unprocessable('列表简介格式错误');
  const trimmed = raw.trim();
  if (Array.from(trimmed).length > 256) b31Unprocessable('列表简介最多 256 字符');
  return trimmed;
}

/** 校验列表可见性枚举，缺省时默认为 `private` 防止意外公开。 */
function validateVisibility(raw: unknown): 'public' | 'private' {
  if (raw === undefined) return 'private';
  if (raw === 'public' || raw === 'private') return raw;
  b31Unprocessable('visibility 仅支持 public 或 private');
}

/** 创建用户列表内存存储实例，支持列表生命周期管理、成员维护与过滤后的时间线读取。 */
export function createUserListStore(checker: ListBlockChecker = {}) {
  let nextListId = 1;
  const lists = new Map<number, UserListRecord & { members: Set<number> }>();

  /** 将内部带 `members` 集合的列表行转换为对外摘要记录（动态计算 `memberCount`）。 */
  function summarize(row: UserListRecord & { members: Set<number> }): UserListRecord {
    return {
      id: row.id,
      ownerId: row.ownerId,
      name: row.name,
      description: row.description,
      visibility: row.visibility,
      memberCount: row.members.size,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    };
  }

  /** 按 ID 升序列出指定所有者创建的全部列表。 */
  function ownedLists(ownerId: number): UserListRecord[] {
    return Array.from(lists.values())
      .filter(row => row.ownerId === ownerId)
      .sort((a, b) => a.id - b.id)
      .map(summarize);
  }

  /** 创建新列表；校验单用户 20 个列表上限并验证名称、简介与可见性。 */
  function create(ownerId: number, input: Record<string, unknown>, now = new Date()): UserListRecord {
    const count = Array.from(lists.values()).filter(row => row.ownerId === ownerId).length;
    if (count >= MAX_LISTS_PER_USER) {
      b31Unprocessable(`单个用户最多创建 ${MAX_LISTS_PER_USER} 个列表`);
    }
    const stamp = now.toISOString();
    const row = {
      id: nextListId++,
      ownerId,
      name: validateName(input.name),
      description: validateDescription(input.description),
      visibility: validateVisibility(input.visibility),
      memberCount: 0,
      createdAt: stamp,
      updatedAt: stamp,
      members: new Set<number>()
    };
    lists.set(row.id, row);
    return summarize(row);
  }

  /** 读取单个列表详情；私有列表对非所有者返回 404 以隐藏其存在性。 */
  function get(listId: number, viewerId: number): UserListRecord {
    const row = lists.get(listId);
    if (!row || (row.visibility === 'private' && row.ownerId !== viewerId)) {
      b31NotFound('列表不存在');
    }
    return summarize(row);
  }

  /** 局部更新列表元信息；仅列表所有者可修改。 */
  function patch(
    listId: number,
    actorId: number,
    input: Record<string, unknown>,
    now = new Date()
  ): UserListRecord {
    const row = lists.get(listId);
    if (!row || row.ownerId !== actorId) b31NotFound('列表不存在');
    if ('name' in input) row.name = validateName(input.name);
    if ('description' in input) row.description = validateDescription(input.description);
    if ('visibility' in input) row.visibility = validateVisibility(input.visibility);
    row.updatedAt = now.toISOString();
    return summarize(row);
  }

  /** 删除指定列表；仅列表所有者可删除，否则返回 404。 */
  function remove(listId: number, actorId: number): { deleted: true; id: number } {
    const row = lists.get(listId);
    if (!row || row.ownerId !== actorId) b31NotFound('列表不存在');
    lists.delete(listId);
    return { deleted: true, id: listId };
  }

  /**
   * 幂等向列表添加成员：校验列表所有权、目标正整数 ID 与双向拉黑状态，
   * 仅在目标尚不在成员集中时检查 200 人上限并执行插入。
   */
  function addMember(listId: number, actorId: number, targetUserId: number, blockChecker = checker): UserListRecord {
    const row = lists.get(listId);
    if (!row || row.ownerId !== actorId) b31NotFound('列表不存在');
    if (!Number.isInteger(targetUserId) || targetUserId <= 0) b31Unprocessable('成员 ID 无效');
    if (blockChecker.isBlockedPair?.(actorId, targetUserId)) {
      b31Unprocessable('存在双向屏蔽关系，禁止加入列表');
    }
    if (!row.members.has(targetUserId)) {
      if (row.members.size >= MAX_MEMBERS_PER_LIST) {
        b31Unprocessable(`单个列表最多包含 ${MAX_MEMBERS_PER_LIST} 名成员`);
      }
      row.members.add(targetUserId);
    }
    return summarize(row);
  }

  /** 从列表移除指定成员（若成员本就不存在则幂等成功）。 */
  function removeMember(listId: number, actorId: number, targetUserId: number): UserListRecord {
    const row = lists.get(listId);
    if (!row || row.ownerId !== actorId) b31NotFound('列表不存在');
    row.members.delete(targetUserId);
    return summarize(row);
  }

  /**
   * 聚合列表成员的时间线帖子：
   * 校验列表可见权后，仅保留未删除、作者在列表内、帖子公开（或为查看者本人）且与查看者无双向屏蔽的帖子，按 ID 倒序返回。
   */
  function timeline(
    listId: number,
    viewerId: number,
    allPosts: ThreadPostRecord[],
    blockChecker = checker
  ): ThreadPostRecord[] {
    const row = lists.get(listId);
    if (!row || (row.visibility === 'private' && row.ownerId !== viewerId)) {
      b31NotFound('列表不存在');
    }
    return allPosts
      .filter(
        post =>
          !post.deleted &&
          row.members.has(post.authorId) &&
          (post.visibility === 'public' || post.authorId === viewerId) &&
          !blockChecker.isBlockedPair?.(viewerId, post.authorId)
      )
      .sort((a, b) => b.id - a.id);
  }

  return { ownedLists, create, get, patch, remove, addMember, removeMember, timeline };
}

/** 默认进程级单例用户列表存储，供 B3.1 列表路由共用。 */
export const defaultUserListStore = createUserListStore();
