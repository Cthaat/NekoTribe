// 群组与成员关系行级排他锁 SQL 定义。
// 跨群组转让、解散、成员变更与群组知识库写入共享同一组锁语句，
// 调用方必须严格遵循“先锁 n_groups，再锁 n_group_members”的统一顺序以杜绝并发死锁。

/** 锁定目标群组主记录（`FOR UPDATE`），串行化群组级状态变更与权限检查。 */
export const groupMembershipLockSql = `SELECT owner_id, privacy, join_approval, is_active, is_deleted FROM n_groups WHERE group_id=:group_id FOR UPDATE`;
/** 锁定指定用户在群组内的成员关系行（`FOR UPDATE`），防止角色降级或踢出与业务写入交错。 */
export const groupMembershipReadSql = `SELECT role,status FROM n_group_members WHERE group_id=:group_id AND user_id=:user_id FOR UPDATE`;
