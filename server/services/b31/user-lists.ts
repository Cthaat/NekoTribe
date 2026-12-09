import { b31NotFound, b31Unprocessable } from './errors';
import type { ThreadPostRecord } from './post-threads';

export const MAX_LISTS_PER_USER = 20;
export const MAX_MEMBERS_PER_LIST = 200;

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

export interface ListBlockChecker {
  isBlockedPair?: (a: number, b: number) => boolean;
}

function validateName(raw: unknown): string {
  if (typeof raw !== 'string') b31Unprocessable('列表名称必填');
  const trimmed = raw.trim();
  const len = Array.from(trimmed).length;
  if (len < 1 || len > 64) b31Unprocessable('列表名称长度须为 1-64 字符');
  return trimmed;
}

function validateDescription(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') b31Unprocessable('列表简介格式错误');
  const trimmed = raw.trim();
  if (Array.from(trimmed).length > 256) b31Unprocessable('列表简介最多 256 字符');
  return trimmed;
}

function validateVisibility(raw: unknown): 'public' | 'private' {
  if (raw === undefined) return 'private';
  if (raw === 'public' || raw === 'private') return raw;
  b31Unprocessable('visibility 仅支持 public 或 private');
}

export function createUserListStore(checker: ListBlockChecker = {}) {
  let nextListId = 1;
  const lists = new Map<number, UserListRecord & { members: Set<number> }>();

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

  function ownedLists(ownerId: number): UserListRecord[] {
    return Array.from(lists.values())
      .filter(row => row.ownerId === ownerId)
      .sort((a, b) => a.id - b.id)
      .map(summarize);
  }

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

  function get(listId: number, viewerId: number): UserListRecord {
    const row = lists.get(listId);
    if (!row || (row.visibility === 'private' && row.ownerId !== viewerId)) {
      b31NotFound('列表不存在');
    }
    return summarize(row);
  }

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

  function remove(listId: number, actorId: number): { deleted: true; id: number } {
    const row = lists.get(listId);
    if (!row || row.ownerId !== actorId) b31NotFound('列表不存在');
    lists.delete(listId);
    return { deleted: true, id: listId };
  }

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

  function removeMember(listId: number, actorId: number, targetUserId: number): UserListRecord {
    const row = lists.get(listId);
    if (!row || row.ownerId !== actorId) b31NotFound('列表不存在');
    row.members.delete(targetUserId);
    return summarize(row);
  }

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

export const defaultUserListStore = createUserListStore();
