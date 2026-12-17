/**
 * 群组邀请参数校验与回执匹配工具。
 * 职责：负责群组邀请码规范化、被邀请人选择态三态解析，以及接受/拒绝群组邀请接口回执的一致性校验。
 */

/**
 * 校验并规范化群组邀请码（去除首尾空白后仅允许 1~32 位字母数字，并统一转为大写）。
 * 输入非字符串或不满足格式约束时返回 `null`。
 */
export function normalizeGroupInviteCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim();
  return /^[a-zA-Z0-9]{1,32}$/.test(code) ? code.toUpperCase() : null;
}

/**
 * 根据搜索框输入与已选账号解析群组邀请的目标用户 ID（三态语义）：
 * - 返回 `null`：搜索词为空，允许创建不限对象的通用邀请链接；
 * - 返回正安全整数：已明确选中有效目标账号，用于发起定向邀请；
 * - 返回 `undefined`：用户填写了搜索词但尚未选中有效账号，调用方应阻止提交。
 */
// Empty search permits a link. A populated search requires a selected account.
export function groupInviteeId(query: string, chosenId: number | undefined): number | null | undefined {
  if (!query.trim()) return null;
  return chosenId !== undefined && Number.isSafeInteger(chosenId) && chosenId > 0
    ? chosenId
    : undefined;
}

/**
 * 校验服务端返回的群组邀请响应回执是否与本次操作（邀请 ID、群组 ID 及接受/拒绝意图）完全一致。
 */
export function matchesGroupInviteResponse(
  receipt: { invite_id: number; group_id: number; status: string } | null,
  inviteId: number,
  groupId: number,
  accepted: boolean
): boolean {
  return receipt?.invite_id === inviteId && receipt.group_id === groupId &&
    receipt.status === (accepted ? 'accepted' : 'rejected');
}
