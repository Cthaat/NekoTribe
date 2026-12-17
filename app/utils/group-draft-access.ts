/**
 * 群组草稿功能访问权限判定工具。
 * 职责：集中收口前端是否允许当前用户在指定群组中创建与管理草稿的资格校验规则。
 */
import type { Group } from '@/types/groups';

/**
 * 判断当前用户是否有权使用指定群组的草稿功能。
 * 仅当群组处于活跃状态、公开可见、当前用户成员资格已生效（active），
 * 且角色为群主（owner）或管理员（admin）时返回 `true`。
 */
export function canUseGroupDrafts(group: Group | null | undefined): boolean {
  return group?.isActive === true && group.privacy === 'public' &&
    group.membershipStatus === 'active' &&
    (group.membershipRole === 'owner' || group.membershipRole === 'admin');
}
