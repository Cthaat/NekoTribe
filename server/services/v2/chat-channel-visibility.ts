const offsetPattern = /^(?:[+-](?:0[0-9]|1[01]):[0-5][0-9]|-12:00|\+1[2-3]:[0-5][0-9]|\+14:00)$/;

export function isChatOffset(offset: string | undefined): offset is string {
  return offset?.length === 6 && offsetPattern.test(offset);
}

export function verifiedChannelClock() {
  // These flags require deployment evidence for both clocks and the current grant.
  if (process.env.NEKO_NUXT_CHAT_THREAD_JOIN_SOURCE !== 'verified-joined-at' ||
      process.env.NEKO_NUXT_CHAT_THREAD_ACCESS_WINDOWS !== 'verified-current-channel-grants') return null;
  const channelOffset = process.env.NEKO_NUXT_CHAT_THREAD_UTC_OFFSET;
  const memberOffset = process.env.NEKO_NUXT_CHAT_MEMBER_UTC_OFFSET;
  return isChatOffset(channelOffset) && isChatOffset(memberOffset) ? { channelOffset, memberOffset } : null;
}

export const channelManagementRoles = "'owner', 'admin', 'moderator'";

export const channelMemberFrom = `
    FROM n_chat_channels c
    JOIN n_groups g ON g.group_id = c.group_id
    JOIN n_group_members gm
      ON gm.group_id = c.group_id
     AND gm.user_id = :user_id`;

export const channelMemberEligibility = `c.is_deleted = 0
      AND g.is_active = 1
      AND g.is_deleted = 0
      AND gm.status IN ('active', 'muted')`;

// Both readers supply the current membership window for the message's channel.
export const channelMessageUtc = 'SYS_EXTRACT_UTC(FROM_TZ(m.created_at, :channel_offset))';
export const channelMessageEligibility = `m.is_deleted = 0 AND ${channelMessageUtc} >= membership.joined_utc
  AND NOT EXISTS (
    SELECT 1 FROM n_user_blocks b
    WHERE (b.user_id = :user_id AND b.target_user_id = m.author_id)
       OR (b.user_id = m.author_id AND b.target_user_id = :user_id)
  )`;

export const readableChannelMessages = `
  SELECT e.* FROM eligible_channel e
  WHERE e.thread_root_id IS NULL OR EXISTS (
    SELECT 1 FROM eligible_channel parent
    WHERE parent.message_id = e.thread_root_id AND parent.channel_id = e.channel_id AND parent.group_id = e.group_id
      AND parent.thread_root_id IS NULL
  )`;
