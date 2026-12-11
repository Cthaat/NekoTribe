WITH sample_clock AS (SELECT SYSTIMESTAMP AS sampled_at FROM dual),
actor AS (
    SELECT u.user_id, u.username, u.email FROM n_users u
    WHERE u.user_id = :viewer AND u.is_active = 1 AND u.status = 'active'
),
notifications AS (
    SELECT COUNT(*) AS unread, COUNT(CASE WHEN n.type = 'mention' THEN 1 END) AS mentions
    FROM n_notifications n JOIN actor a ON a.user_id = n.user_id
    WHERE n.deleted_at IS NULL AND n.is_read = 0
)
SELECT
    TO_CHAR(SYS_EXTRACT_UTC(t.sampled_at), 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"') AS updated_at,
    n.unread AS notifications_unread, n.mentions AS mentions_unread,
    (SELECT COUNT(*) FROM n_direct_conversations c
     JOIN v_user_profile_public p ON p.user_id = CASE WHEN c.user_low_id = :viewer
         THEN c.user_high_id ELSE c.user_low_id END
     JOIN n_direct_messages m ON m.conversation_id = c.conversation_id
     LEFT JOIN n_direct_conversation_reads r ON r.conversation_id = c.conversation_id
         AND r.user_id = :viewer
     WHERE :viewer IN (c.user_low_id,c.user_high_id) AND c.is_deleted = 0
         AND m.is_deleted = 0 AND m.sender_id <> :viewer
         AND m.message_id > NVL(r.last_read_message_id,0)) AS dm_unread,
    (SELECT COUNT(*) FROM n_group_members gm
     JOIN n_groups g ON g.group_id = gm.group_id AND g.is_active = 1 AND g.is_deleted = 0
     JOIN n_chat_channels c ON c.group_id = g.group_id AND c.is_deleted = 0
     JOIN n_chat_messages m ON m.channel_id = c.channel_id AND m.is_deleted = 0
     LEFT JOIN n_chat_channel_reads r ON r.channel_id = c.channel_id AND r.user_id = :viewer
     WHERE gm.user_id = :viewer AND gm.status IN ('active','muted')
         AND (c.is_private = 0 OR gm.role IN ('owner','admin','moderator'))
         AND m.message_id > NVL(r.last_read_message_id,0)) AS channel_unread,
    (SELECT COUNT(*) FROM v_group_invite_details i JOIN n_groups g ON g.group_id = i.group_id
     WHERE i.invitee_id = :viewer AND i.status = 'pending' AND g.is_active = 1 AND g.is_deleted = 0
         AND (i.max_uses IS NULL OR NVL(i.used_count,0) < i.max_uses)
         AND (i.expires_at IS NULL OR i.expires_at >= TO_TIMESTAMP(
             TO_CHAR(t.sampled_at,'YYYY-MM-DD HH24:MI:SS.FF9'),'YYYY-MM-DD HH24:MI:SS.FF9'))) AS group_invites_pending,
    CASE WHEN EXISTS (
        SELECT 1 FROM JSON_TABLE(:admins, '$[*]' COLUMNS (account VARCHAR2(4000) PATH '$')) admin
        WHERE admin.account IN (LOWER(a.username),LOWER(a.email))
    ) THEN (SELECT COUNT(*) FROM n_moderation_cases WHERE status = 'pending')
      ELSE 0 END AS moderation_pending
FROM actor a CROSS JOIN notifications n CROSS JOIN sample_clock t
