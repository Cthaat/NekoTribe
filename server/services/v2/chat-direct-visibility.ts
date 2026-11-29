export const activeDirectParticipants = `
  JOIN n_users lo ON lo.user_id = c.user_low_id AND lo.is_active = 1 AND lo.status = 'active'
  JOIN n_users hi ON hi.user_id = c.user_high_id AND hi.is_active = 1 AND hi.status = 'active'`;

export const readableDirectConversation = `c.is_deleted = 0
  AND :user_id IN (c.user_low_id, c.user_high_id)
  AND NOT EXISTS (
    SELECT 1 FROM n_user_blocks b
    WHERE (b.user_id = c.user_low_id AND b.target_user_id = c.user_high_id)
       OR (b.user_id = c.user_high_id AND b.target_user_id = c.user_low_id)
  )`;
