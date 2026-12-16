-- 权威未读摘要单语句 Oracle 快照查询（由 src/unread_summary.rs 通过 include_str! 执行）。
-- 职责：在单一 Oracle SCN 一致性读视图下同时完成查看者账号有效性校验、通知/提及/私信/群聊/群邀请未读汇总及审核待办授权统计。
-- 绑定参数：:viewer（当前查看者 user_id），:admins（实时读取并经策略上限校验的审核员小写账号 JSON 数组）。

-- 固定本次查询的采样时间基准，确保返回的 updated_at 与群邀请过期判断使用完全一致的时刻。
WITH sample_clock AS (SELECT SYSTIMESTAMP AS sampled_at FROM dual),
-- 校验查看者账号处于激活且 active 状态；若无匹配行，整个外层查询返回空集（上层据此判定账号被限制并返回 403）。
actor AS (
    SELECT u.user_id, u.username, u.email FROM n_users u
    WHERE u.user_id = :viewer AND u.is_active = 1 AND u.status = 'active'
),
-- 汇总查看者未软删除且未读的通知总数，同时单独统计其中 mention（提及）类型的未读条数。
notifications AS (
    SELECT COUNT(*) AS unread, COUNT(CASE WHEN n.type = 'mention' THEN 1 END) AS mentions
    FROM n_notifications n JOIN actor a ON a.user_id = n.user_id
    WHERE n.deleted_at IS NULL AND n.is_read = 0
)
SELECT
    TO_CHAR(SYS_EXTRACT_UTC(t.sampled_at), 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"') AS updated_at,
    n.unread AS notifications_unread, n.mentions AS mentions_unread,
    -- 私信未读数：仅计入未删除会话中、对端公开资料有效、由对方发送且消息 ID 大于查看者已读游标的未删除私信。
    (SELECT COUNT(*) FROM n_direct_conversations c
     JOIN v_user_profile_public p ON p.user_id = CASE WHEN c.user_low_id = :viewer
         THEN c.user_high_id ELSE c.user_low_id END
     JOIN n_direct_messages m ON m.conversation_id = c.conversation_id
     LEFT JOIN n_direct_conversation_reads r ON r.conversation_id = c.conversation_id
         AND r.user_id = :viewer
     WHERE :viewer IN (c.user_low_id,c.user_high_id) AND c.is_deleted = 0
         AND m.is_deleted = 0 AND m.sender_id <> :viewer
         AND m.message_id > NVL(r.last_read_message_id,0)) AS dm_unread,
    -- 群聊频道未读数：仅计入活跃未删除群组内 active/muted 成员有权访问的频道（公开频道或管理角色访问私密频道）中超过已读游标的消息。
    (SELECT COUNT(*) FROM n_group_members gm
     JOIN n_groups g ON g.group_id = gm.group_id AND g.is_active = 1 AND g.is_deleted = 0
     JOIN n_chat_channels c ON c.group_id = g.group_id AND c.is_deleted = 0
     JOIN n_chat_messages m ON m.channel_id = c.channel_id AND m.is_deleted = 0
     LEFT JOIN n_chat_channel_reads r ON r.channel_id = c.channel_id AND r.user_id = :viewer
     WHERE gm.user_id = :viewer AND gm.status IN ('active','muted')
         AND (c.is_private = 0 OR gm.role IN ('owner','admin','moderator'))
         AND m.message_id > NVL(r.last_read_message_id,0)) AS channel_unread,
    -- 待处理群邀请数：要求目标群组有效、邀请处于 pending、未达最大使用次数且截至采样时刻尚未过期。
    (SELECT COUNT(*) FROM v_group_invite_details i JOIN n_groups g ON g.group_id = i.group_id
     WHERE i.invitee_id = :viewer AND i.status = 'pending' AND g.is_active = 1 AND g.is_deleted = 0
         AND (i.max_uses IS NULL OR NVL(i.used_count,0) < i.max_uses)
         AND (i.expires_at IS NULL OR i.expires_at >= TO_TIMESTAMP(
             TO_CHAR(t.sampled_at,'YYYY-MM-DD HH24:MI:SS.FF9'),'YYYY-MM-DD HH24:MI:SS.FF9'))) AS group_invites_pending,
    -- 审核待办数：仅当查看者小写用户名或邮箱命中实时 :admins 列表时统计待审工单，非审核员恒返回 0。
    CASE WHEN EXISTS (
        SELECT 1 FROM JSON_TABLE(:admins, '$[*]' COLUMNS (account VARCHAR2(4000) PATH '$')) admin
        WHERE admin.account IN (LOWER(a.username),LOWER(a.email))
    ) THEN (SELECT COUNT(*) FROM n_moderation_cases WHERE status = 'pending')
      ELSE 0 END AS moderation_pending
FROM actor a CROSS JOIN notifications n CROSS JOIN sample_clock t
