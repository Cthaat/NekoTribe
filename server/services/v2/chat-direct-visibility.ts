/**
 * 私聊会话（Direct Conversation）可见性 SQL 片段模块。
 * 统一约束私聊双方账号有效、会话未删除、查看者确为参与者及双方无双向拉黑，
 * 供全局消息搜索及其他私聊读路径共享。
 */

/** 关联私聊低位与高位参与者用户记录，要求双方账号均处于启用且 `active` 状态。 */
export const activeDirectParticipants = `
  JOIN n_users lo ON lo.user_id = c.user_low_id AND lo.is_active = 1 AND lo.status = 'active'
  JOIN n_users hi ON hi.user_id = c.user_high_id AND hi.is_active = 1 AND hi.status = 'active'`;

/**
 * 私聊会话可读过滤条件：
 * 会话未被删除、当前查看者（`:user_id`）属于会话双方之一，且双方不存在任一方向的拉黑记录。
 */
export const readableDirectConversation = `c.is_deleted = 0
  AND :user_id IN (c.user_low_id, c.user_high_id)
  AND NOT EXISTS (
    SELECT 1 FROM n_user_blocks b
    WHERE (b.user_id = c.user_low_id AND b.target_user_id = c.user_high_id)
       OR (b.user_id = c.user_high_id AND b.target_user_id = c.user_low_id)
  )`;
