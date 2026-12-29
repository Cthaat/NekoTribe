// Reviewed feature schema authority. Recorded steps are immutable; add a new step for changes.
function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
export const moderationSettings = freeze([
  {
    "key": "auto_hide_report_threshold",
    "value": "10",
    "value_type": "number",
    "label": "Auto-hide threshold",
    "description": "Automatically flags content when report count reaches this number."
  },
  {
    "key": "require_note_on_reject",
    "value": "true",
    "value_type": "boolean",
    "label": "Require rejection note",
    "description": "Moderators should leave a note when rejecting or removing content."
  },
  {
    "key": "allow_moderator_claim",
    "value": "true",
    "value_type": "boolean",
    "label": "Allow queue claiming",
    "description": "Moderators can claim and release moderation cases."
  },
  {
    "key": "default_mute_hours",
    "value": "24",
    "value_type": "number",
    "label": "Default mute duration",
    "description": "Default number of hours for user mute actions."
  }
]);
const definitions = [
  {
    "id": "ai-conversations",
    "steps": [
      {
        "id": "t14-ai-conversations-n_ai_conversations",
        "kind": "table",
        "name": "N_AI_CONVERSATIONS",
        "sql": `CREATE TABLE n_ai_conversations (
conversation_id VARCHAR2(36) PRIMARY KEY,
owner_user_id NUMBER(10) NOT NULL,
purpose VARCHAR2(20) NOT NULL,
group_id NUMBER(15),
title VARCHAR2(200),
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT ck_ai_conv_purpose CHECK (purpose IN ('knowledge', 'writing', 'group', 'moderation')),
CONSTRAINT fk_ai_conv_owner FOREIGN KEY (owner_user_id) REFERENCES n_users(user_id) ON DELETE CASCADE
)`
      },
      {
        "id": "t14-ai-conversations-n_ai_messages",
        "kind": "table",
        "name": "N_AI_MESSAGES",
        "sql": `CREATE TABLE n_ai_messages (
message_id VARCHAR2(36) PRIMARY KEY,
conversation_id VARCHAR2(36) NOT NULL,
sequence_no NUMBER(10) NOT NULL,
role VARCHAR2(20) NOT NULL,
content CLOB NOT NULL,
tool_history CLOB,
model_id VARCHAR2(128),
model_version VARCHAR2(128),
config_revision NUMBER(15),
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT uq_ai_message_sequence UNIQUE (conversation_id, sequence_no),
CONSTRAINT ck_ai_message_sequence CHECK (sequence_no > 0),
CONSTRAINT ck_ai_message_role CHECK (role IN ('user', 'assistant', 'tool')),
CONSTRAINT fk_ai_message_conversation FOREIGN KEY (conversation_id) REFERENCES n_ai_conversations(conversation_id) ON DELETE CASCADE
)`
      },
      {
        "id": "t14-ai-conversations-idx_ai_conv_owner",
        "kind": "index",
        "name": "IDX_AI_CONV_OWNER",
        "sql": `CREATE INDEX idx_ai_conv_owner ON n_ai_conversations (owner_user_id, updated_at)`
      },
      {
        "id": "ai-conversations-title-char",
        "kind": "column",
        "name": "TITLE",
        "previousCharUsed": "B",
        "sql": `ALTER TABLE n_ai_conversations MODIFY (title VARCHAR2(200 CHAR))`
      },
      {
        "id": "ai-conversations-group-id-precision",
        "kind": "column",
        "name": "GROUP_ID",
        "previousType": "NUMBER(15)",
        "sql": `ALTER TABLE n_ai_conversations MODIFY (group_id NUMBER(19))`
      },
      {
        "id": "ai-conversations-knowledge-scope",
        "kind": "column",
        "name": "KNOWLEDGE_SCOPE",
        "sql": `ALTER TABLE n_ai_conversations ADD (
knowledge_scope VARCHAR2(8 CHAR) DEFAULT 'public' NOT NULL,
CONSTRAINT ck_ai_knowledge_scope CHECK (
  (purpose <> 'knowledge' AND knowledge_scope = 'public')
  OR (purpose = 'knowledge' AND (
    (knowledge_scope IN ('public', 'personal') AND group_id IS NULL)
    OR (knowledge_scope = 'group' AND group_id IS NOT NULL)
  ))
)
)`
      }
    ]
  },
  {
    "id": "two-factor",
    "steps": [
      {
        "id": "t13-two-factor-seq_2fa_recovery_code_id",
        "kind": "sequence",
        "name": "SEQ_2FA_RECOVERY_CODE_ID",
        "sql": `CREATE SEQUENCE seq_2fa_recovery_code_id
START WITH 1 INCREMENT BY 1 NOCACHE NOCYCLE`,
        "targetTable": "N_USER_TWO_FACTOR_RECOVERY_CODES",
        "targetColumn": "RECOVERY_CODE_ID"
      },
      {
        "id": "t13-two-factor-seq_2fa_trusted_device_id",
        "kind": "sequence",
        "name": "SEQ_2FA_TRUSTED_DEVICE_ID",
        "sql": `CREATE SEQUENCE seq_2fa_trusted_device_id
START WITH 1 INCREMENT BY 1 NOCACHE NOCYCLE`,
        "targetTable": "N_USER_TWO_FACTOR_TRUSTED_DEVICES",
        "targetColumn": "TRUSTED_DEVICE_ID"
      },
      {
        "id": "t13-two-factor-n_user_two_factor_secrets",
        "kind": "table",
        "name": "N_USER_TWO_FACTOR_SECRETS",
        "sql": `CREATE TABLE n_user_two_factor_secrets (
user_id            NUMBER(10) PRIMARY KEY,
secret_encrypted   VARCHAR2(512) NOT NULL,
secret_iv          VARCHAR2(64) NOT NULL,
secret_auth_tag    VARCHAR2(64) NOT NULL,
confirmed_at       TIMESTAMP,
enabled_at         TIMESTAMP,
created_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
updated_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT fk_2fa_secret_user FOREIGN KEY (user_id)
REFERENCES n_users(user_id) ON DELETE CASCADE
)`
      },
      {
        "id": "t13-two-factor-n_user_two_factor_recovery_codes",
        "kind": "table",
        "name": "N_USER_TWO_FACTOR_RECOVERY_CODES",
        "sql": `CREATE TABLE n_user_two_factor_recovery_codes (
recovery_code_id   NUMBER(15) PRIMARY KEY,
user_id            NUMBER(10) NOT NULL,
code_hash          VARCHAR2(255) NOT NULL,
used_at            TIMESTAMP,
created_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT fk_2fa_recovery_user FOREIGN KEY (user_id)
REFERENCES n_users(user_id) ON DELETE CASCADE
)`
      },
      {
        "id": "t13-two-factor-n_user_two_factor_trusted_devices",
        "kind": "table",
        "name": "N_USER_TWO_FACTOR_TRUSTED_DEVICES",
        "sql": `CREATE TABLE n_user_two_factor_trusted_devices (
trusted_device_id  NUMBER(15) PRIMARY KEY,
user_id            NUMBER(10) NOT NULL,
device_fingerprint VARCHAR2(200) NOT NULL,
device_info        VARCHAR2(200),
ip_address         VARCHAR2(64),
user_agent         VARCHAR2(500),
expires_at         TIMESTAMP NOT NULL,
revoked_at         TIMESTAMP,
created_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
last_used_at       TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT fk_2fa_trusted_user FOREIGN KEY (user_id)
REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT uk_2fa_trusted_device UNIQUE (user_id, device_fingerprint)
)`
      },
      {
        "id": "t13-two-factor-n_auth_two_factor_challenges",
        "kind": "table",
        "name": "N_AUTH_TWO_FACTOR_CHALLENGES",
        "sql": `CREATE TABLE n_auth_two_factor_challenges (
challenge_id       VARCHAR2(80) PRIMARY KEY,
user_id            NUMBER(10) NOT NULL,
remember_me        NUMBER(1) DEFAULT 0 NOT NULL
CHECK (remember_me IN (0, 1)),
device_info        VARCHAR2(200),
device_fingerprint VARCHAR2(200),
ip_address         VARCHAR2(64),
user_agent         VARCHAR2(500),
expires_at         TIMESTAMP NOT NULL,
consumed_at        TIMESTAMP,
created_at         TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT fk_2fa_challenge_user FOREIGN KEY (user_id)
REFERENCES n_users(user_id) ON DELETE CASCADE
)`
      },
      {
        "id": "t13-two-factor-idx_2fa_recovery_user",
        "kind": "index",
        "name": "IDX_2FA_RECOVERY_USER",
        "sql": `CREATE INDEX idx_2fa_recovery_user
ON n_user_two_factor_recovery_codes(user_id, used_at)`
      },
      {
        "id": "t13-two-factor-idx_2fa_challenge_user",
        "kind": "index",
        "name": "IDX_2FA_CHALLENGE_USER",
        "sql": `CREATE INDEX idx_2fa_challenge_user
ON n_auth_two_factor_challenges(user_id, expires_at, consumed_at)`
      },
      {
        "id": "t13-two-factor-idx_2fa_trusted_user",
        "kind": "index",
        "name": "IDX_2FA_TRUSTED_USER",
        "sql": `CREATE INDEX idx_2fa_trusted_user
ON n_user_two_factor_trusted_devices(user_id, expires_at, revoked_at)`
      }
    ]
  },
  {
    "id": "groups",
    "steps": [
      {
        "id": "t13-groups-n_groups.category",
        "kind": "column",
        "name": "N_GROUPS.CATEGORY",
        "sql": `ALTER TABLE n_groups ADD (category VARCHAR2(30))`
      },
      {
        "id": "t13-groups-n_group_tags",
        "kind": "table",
        "name": "N_GROUP_TAGS",
        "sql": `CREATE TABLE n_group_tags (
group_id NUMBER(19) NOT NULL,
tag VARCHAR2(50) NOT NULL,
tag_lower VARCHAR2(50) NOT NULL,
created_at TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
CONSTRAINT pk_group_tags PRIMARY KEY (group_id, tag_lower),
CONSTRAINT fk_group_tags_group FOREIGN KEY (group_id)
REFERENCES n_groups(group_id) ON DELETE CASCADE
)`
      },
      {
        "id": "t13-groups-n_group_notification_preferences",
        "kind": "table",
        "name": "N_GROUP_NOTIFICATION_PREFERENCES",
        "sql": `CREATE TABLE n_group_notification_preferences (
user_id NUMBER(10) NOT NULL,
group_id NUMBER(19) NOT NULL,
is_enabled NUMBER(1) DEFAULT 1 NOT NULL,
updated_at TIMESTAMP DEFAULT SYSTIMESTAMP NOT NULL,
CONSTRAINT pk_group_notif_prefs PRIMARY KEY (user_id, group_id),
CONSTRAINT ck_group_notif_prefs_enabled CHECK (is_enabled IN (0, 1)),
CONSTRAINT fk_group_notif_prefs_user FOREIGN KEY (user_id)
REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT fk_group_notif_prefs_group FOREIGN KEY (group_id)
REFERENCES n_groups(group_id) ON DELETE CASCADE
)`
      }
    ]
  },
  {
    "id": "user-settings",
    "steps": [
      {
        "id": "t13-user-settings-n_user_settings.ai_sentiment_enabled",
        "kind": "column",
        "name": "N_USER_SETTINGS.AI_SENTIMENT_ENABLED",
        "sql": `ALTER TABLE n_user_settings ADD (
ai_sentiment_enabled NUMBER(1) DEFAULT 0 NOT NULL
CHECK (ai_sentiment_enabled IN (0, 1))
)`
      },
      {
        "id": "t13-user-settings-n_user_settings.ai_sentiment_model_id",
        "kind": "column",
        "name": "N_USER_SETTINGS.AI_SENTIMENT_MODEL_ID",
        "sql": `ALTER TABLE n_user_settings ADD (
ai_sentiment_model_id VARCHAR2(128)
)`
      },
      {
        "id": "t13-user-settings-n_user_settings.ai_sentiment_return_probabilities",
        "kind": "column",
        "name": "N_USER_SETTINGS.AI_SENTIMENT_RETURN_PROBABILITIES",
        "sql": `ALTER TABLE n_user_settings ADD (
ai_sentiment_return_probabilities NUMBER(1) DEFAULT 1 NOT NULL
CHECK (ai_sentiment_return_probabilities IN (0, 1))
)`
      },
      {
        "id": "t13-user-settings-n_user_settings.ai_sentiment_include_metadata",
        "kind": "column",
        "name": "N_USER_SETTINGS.AI_SENTIMENT_INCLUDE_METADATA",
        "sql": `ALTER TABLE n_user_settings ADD (
ai_sentiment_include_metadata NUMBER(1) DEFAULT 0 NOT NULL
CHECK (ai_sentiment_include_metadata IN (0, 1))
)`
      },
      {
        "id": "t13-user-settings-n_user_settings.ai_sentiment_top_k",
        "kind": "column",
        "name": "N_USER_SETTINGS.AI_SENTIMENT_TOP_K",
        "sql": `ALTER TABLE n_user_settings ADD (
ai_sentiment_top_k NUMBER(2) DEFAULT 3 NOT NULL
CHECK (ai_sentiment_top_k BETWEEN 1 AND 10)
)`
      }
    ]
  },
  {
    "id": "media",
    "steps": [
      {
        "id": "t13-media-n_media_assets.description",
        "kind": "column",
        "name": "N_MEDIA_ASSETS.DESCRIPTION",
        "sql": `ALTER TABLE n_media_assets ADD (description VARCHAR2(1000))`
      }
    ]
  },
  {
    "id": "moderation",
    "steps": [
      {
        "id": "t13-moderation-seq_moderation_report_id",
        "kind": "sequence",
        "name": "SEQ_MODERATION_REPORT_ID",
        "sql": `CREATE SEQUENCE seq_moderation_report_id START WITH 1100000 INCREMENT BY 1 NOCACHE NOCYCLE`,
        "targetTable": "N_MODERATION_REPORTS",
        "targetColumn": "REPORT_ID"
      },
      {
        "id": "t13-moderation-seq_moderation_case_id",
        "kind": "sequence",
        "name": "SEQ_MODERATION_CASE_ID",
        "sql": `CREATE SEQUENCE seq_moderation_case_id START WITH 1200000 INCREMENT BY 1 NOCACHE NOCYCLE`,
        "targetTable": "N_MODERATION_CASES",
        "targetColumn": "CASE_ID"
      },
      {
        "id": "t13-moderation-seq_moderation_action_id",
        "kind": "sequence",
        "name": "SEQ_MODERATION_ACTION_ID",
        "sql": `CREATE SEQUENCE seq_moderation_action_id START WITH 1300000 INCREMENT BY 1 NOCACHE NOCYCLE`,
        "targetTable": "N_MODERATION_ACTIONS",
        "targetColumn": "ACTION_ID"
      },
      {
        "id": "t13-moderation-seq_moderation_restriction_id",
        "kind": "sequence",
        "name": "SEQ_MODERATION_RESTRICTION_ID",
        "sql": `CREATE SEQUENCE seq_moderation_restriction_id START WITH 1400000 INCREMENT BY 1 NOCACHE NOCYCLE`,
        "targetTable": "N_MODERATION_USER_RESTRICTIONS",
        "targetColumn": "RESTRICTION_ID"
      },
      {
        "id": "t13-moderation-n_moderation_reports",
        "kind": "table",
        "name": "N_MODERATION_REPORTS",
        "sql": `CREATE TABLE n_moderation_reports (
report_id NUMBER(15) PRIMARY KEY,
target_type VARCHAR2(20) NOT NULL,
target_id NUMBER(15) NOT NULL,
reporter_user_id NUMBER(10),
reason VARCHAR2(30) NOT NULL,
description VARCHAR2(1000),
evidence_url VARCHAR2(1000),
status VARCHAR2(20) DEFAULT 'pending' NOT NULL,
priority VARCHAR2(20) DEFAULT 'normal' NOT NULL,
handled_by NUMBER(10),
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
resolved_at TIMESTAMP,
CONSTRAINT ck_mod_reports_target CHECK (target_type IN ('post', 'comment', 'user', 'group_post', 'group_comment')),
CONSTRAINT ck_mod_reports_reason CHECK (reason IN ('spam', 'harassment', 'hate', 'violence', 'adult', 'misinformation', 'copyright', 'other')),
CONSTRAINT ck_mod_reports_status CHECK (status IN ('pending', 'in_review', 'resolved', 'dismissed')),
CONSTRAINT ck_mod_reports_priority CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
CONSTRAINT fk_mod_reports_reporter FOREIGN KEY (reporter_user_id) REFERENCES n_users(user_id),
CONSTRAINT fk_mod_reports_handler FOREIGN KEY (handled_by) REFERENCES n_users(user_id)
)`
      },
      {
        "id": "t13-moderation-n_moderation_cases",
        "kind": "table",
        "name": "N_MODERATION_CASES",
        "sql": `CREATE TABLE n_moderation_cases (
case_id NUMBER(15) PRIMARY KEY,
target_type VARCHAR2(20) NOT NULL,
target_id NUMBER(15) NOT NULL,
status VARCHAR2(20) DEFAULT 'pending' NOT NULL,
priority VARCHAR2(20) DEFAULT 'normal' NOT NULL,
assigned_to NUMBER(10),
report_count NUMBER(10) DEFAULT 0 NOT NULL,
latest_reported_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
resolved_at TIMESTAMP,
CONSTRAINT uk_mod_cases_target UNIQUE (target_type, target_id),
CONSTRAINT ck_mod_cases_target CHECK (target_type IN ('post', 'comment', 'user', 'group_post', 'group_comment')),
CONSTRAINT ck_mod_cases_status CHECK (status IN ('pending', 'approved', 'rejected', 'flagged', 'removed', 'restored')),
CONSTRAINT ck_mod_cases_priority CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
CONSTRAINT fk_mod_cases_assignee FOREIGN KEY (assigned_to) REFERENCES n_users(user_id)
)`
      },
      {
        "id": "t13-moderation-n_moderation_actions",
        "kind": "table",
        "name": "N_MODERATION_ACTIONS",
        "sql": `CREATE TABLE n_moderation_actions (
action_id NUMBER(15) PRIMARY KEY,
case_id NUMBER(15),
target_type VARCHAR2(20) NOT NULL,
target_id NUMBER(15) NOT NULL,
action VARCHAR2(30) NOT NULL,
moderator_user_id NUMBER(10) NOT NULL,
reason VARCHAR2(200),
note CLOB,
duration_hours NUMBER(10),
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT fk_mod_actions_case FOREIGN KEY (case_id) REFERENCES n_moderation_cases(case_id),
CONSTRAINT fk_mod_actions_user FOREIGN KEY (moderator_user_id) REFERENCES n_users(user_id)
)`
      },
      {
        "id": "t13-moderation-n_moderation_user_restrictions",
        "kind": "table",
        "name": "N_MODERATION_USER_RESTRICTIONS",
        "sql": `CREATE TABLE n_moderation_user_restrictions (
restriction_id NUMBER(15) PRIMARY KEY,
user_id NUMBER(10) NOT NULL,
restriction_type VARCHAR2(20) NOT NULL,
status VARCHAR2(20) DEFAULT 'active' NOT NULL,
reason VARCHAR2(200),
starts_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
ends_at TIMESTAMP,
created_by NUMBER(10) NOT NULL,
revoked_by NUMBER(10),
revoked_at TIMESTAMP,
CONSTRAINT ck_mod_restriction_type CHECK (restriction_type IN ('ban', 'mute')),
CONSTRAINT ck_mod_restriction_status CHECK (status IN ('active', 'revoked', 'expired')),
CONSTRAINT fk_mod_restriction_user FOREIGN KEY (user_id) REFERENCES n_users(user_id),
CONSTRAINT fk_mod_restriction_created FOREIGN KEY (created_by) REFERENCES n_users(user_id),
CONSTRAINT fk_mod_restriction_revoked FOREIGN KEY (revoked_by) REFERENCES n_users(user_id)
)`
      },
      {
        "id": "t13-moderation-n_moderation_settings",
        "kind": "table",
        "name": "N_MODERATION_SETTINGS",
        "sql": `CREATE TABLE n_moderation_settings (
setting_key VARCHAR2(80) PRIMARY KEY,
setting_value VARCHAR2(1000) NOT NULL,
value_type VARCHAR2(20) DEFAULT 'string' NOT NULL,
label VARCHAR2(120) NOT NULL,
description VARCHAR2(500),
updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
updated_by NUMBER(10),
CONSTRAINT ck_mod_settings_type CHECK (value_type IN ('boolean', 'number', 'string')),
CONSTRAINT fk_mod_settings_user FOREIGN KEY (updated_by) REFERENCES n_users(user_id)
)`
      }
    ]
  },
  {
    "id": "ai-terms",
    "steps": [
      {
        "id": "t15-ai-terms-n_ai_terms_active",
        "kind": "table",
        "name": "N_AI_TERMS_ACTIVE",
        "sql": `CREATE TABLE n_ai_terms_active (
singleton_id NUMBER(1) PRIMARY KEY,
catalog_digest VARCHAR2(64) NOT NULL,
generation NUMBER(15) NOT NULL,
enabled NUMBER(1) NOT NULL,
updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT ck_ai_terms_singleton CHECK (singleton_id = 1),
CONSTRAINT ck_ai_terms_generation CHECK (generation > 0),
CONSTRAINT ck_ai_terms_enabled CHECK (enabled IN (0, 1))
)`
      }
    ]
  },
  {
    "id": "ai-skills",
    "steps": [
      {
        "id": "t16-ai-skills-n_ai_skill_config",
        "kind": "table",
        "name": "N_AI_SKILL_CONFIG",
        "sql": `CREATE TABLE n_ai_skill_config (
singleton_id NUMBER(1) PRIMARY KEY,
generation NUMBER(15) NOT NULL,
enabled_ids VARCHAR2(512) NOT NULL,
updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT ck_ai_skill_singleton CHECK (singleton_id = 1),
CONSTRAINT ck_ai_skill_generation CHECK (generation > 0)
)`
      }
    ]
  },
  {
    "id": "recommendation-feedback",
    "steps": [
      {
        "id": "t17-recommendation-feedback-n_recommendation_feedback",
        "kind": "table",
        "name": "N_RECOMMENDATION_FEEDBACK",
        "sql": `CREATE TABLE n_recommendation_feedback (
user_id NUMBER(10) NOT NULL,
resource_type VARCHAR2(16) NOT NULL,
resource_id NUMBER(16) NOT NULL,
action VARCHAR2(20) NOT NULL,
reason VARCHAR2(500),
updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT pk_recommendation_feedback PRIMARY KEY (user_id, resource_type, resource_id),
CONSTRAINT fk_rec_feedback_user FOREIGN KEY (user_id) REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT ck_rec_feedback_type CHECK (resource_type IN ('post', 'user', 'group', 'tag')),
CONSTRAINT ck_rec_feedback_id CHECK (resource_id > 0),
CONSTRAINT ck_rec_feedback_action CHECK (action IN ('not_interested', 'show_less'))
)`
      }
    ]
  },
  {
    "id": "ai-moderation-feedback",
    "steps": [
      {
        "id": "t18-ai-moderation-feedback-n_ai_moderation_feedback",
        "kind": "table",
        "name": "N_AI_MODERATION_FEEDBACK",
        "sql": `CREATE TABLE n_ai_moderation_feedback (
message_id VARCHAR2(36) PRIMARY KEY,
rating VARCHAR2(16) NOT NULL,
updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT fk_ai_mod_feedback_message FOREIGN KEY (message_id) REFERENCES n_ai_messages(message_id) ON DELETE CASCADE,
CONSTRAINT ck_ai_mod_feedback_rating CHECK (rating IN ('helpful', 'incorrect', 'insufficient'))
)`
      }
    ]
  },
  {
    "id": "media-access-scope",
    "steps": [
      {
        "id": "t19-media-n_media_assets.access_scope",
        "kind": "column",
        "name": "N_MEDIA_ASSETS.ACCESS_SCOPE",
        "sql": `ALTER TABLE n_media_assets ADD (
access_scope VARCHAR2(16) DEFAULT 'public' NOT NULL CHECK (access_scope IN ('public', 'chat', 'post'))
)`
      }
    ]
  },
  {
    "id": "ai-user-provider",
    "steps": [
      {
        "id": "t20-ai-user-provider",
        "kind": "table",
        "name": "N_AI_USER_PROVIDERS",
        "sql": `CREATE TABLE n_ai_user_providers (
user_id NUMBER(10) PRIMARY KEY,
preset_id VARCHAR2(8 CHAR) NOT NULL,
base_url VARCHAR2(500 CHAR) NOT NULL,
model_name VARCHAR2(128 CHAR) NOT NULL,
secret_box VARCHAR2(724 CHAR) NOT NULL,
enabled NUMBER(1) DEFAULT 0 NOT NULL,
revision NUMBER(15) NOT NULL,
updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT fk_ai_provider_user FOREIGN KEY (user_id) REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT ck_ai_provider_preset CHECK (preset_id IN ('default', 'provided')),
CONSTRAINT ck_ai_provider_enabled CHECK (enabled IN (0, 1)),
CONSTRAINT ck_ai_provider_revision CHECK (revision > 0)
)`
      }
    ]
  },
  {
    "id": "direct-message-extras",
    "steps": [
      {
        "id": "t21-direct-message-media",
        "kind": "table",
        "name": "N_DIRECT_MESSAGE_MEDIA",
        "sql": `CREATE TABLE n_direct_message_media (
message_id NUMBER(19) NOT NULL,
media_id NUMBER(15) NOT NULL,
position NUMBER(5) NOT NULL,
CONSTRAINT pk_direct_message_media PRIMARY KEY (message_id, media_id),
CONSTRAINT uk_direct_message_media_asset UNIQUE (media_id),
CONSTRAINT uk_direct_message_media_pos UNIQUE (message_id, position),
CONSTRAINT fk_direct_media_message FOREIGN KEY (message_id) REFERENCES n_direct_messages(message_id) ON DELETE CASCADE,
CONSTRAINT fk_direct_media_asset FOREIGN KEY (media_id) REFERENCES n_media_assets(media_id) ON DELETE CASCADE,
CONSTRAINT ck_direct_media_position CHECK (position BETWEEN 1 AND 32)
)`
      },
      {
        "id": "t21-direct-message-replies",
        "kind": "table",
        "name": "N_DIRECT_MESSAGE_REPLIES",
        "sql": `CREATE TABLE n_direct_message_replies (
message_id NUMBER(19) PRIMARY KEY,
reply_to_message_id NUMBER(19) NOT NULL,
CONSTRAINT fk_direct_reply_message FOREIGN KEY (message_id) REFERENCES n_direct_messages(message_id) ON DELETE CASCADE,
CONSTRAINT fk_direct_reply_target FOREIGN KEY (reply_to_message_id) REFERENCES n_direct_messages(message_id) ON DELETE CASCADE
)`
      },
      {
        "id": "t21-direct-message-reactions",
        "kind": "table",
        "name": "N_DIRECT_MESSAGE_REACTIONS",
        "sql": `CREATE TABLE n_direct_message_reactions (
message_id NUMBER(19) NOT NULL,
user_id NUMBER(10) NOT NULL,
emoji VARCHAR2(32 CHAR) NOT NULL,
CONSTRAINT pk_direct_message_reactions PRIMARY KEY (message_id, user_id, emoji),
CONSTRAINT fk_direct_react_message FOREIGN KEY (message_id) REFERENCES n_direct_messages(message_id) ON DELETE CASCADE,
CONSTRAINT fk_direct_react_user FOREIGN KEY (user_id) REFERENCES n_users(user_id) ON DELETE CASCADE
)`
      }
    ]
  },
  {
    "id": "post-polls",
    "steps": [
      {
        "id": "t22-post-polls",
        "kind": "table",
        "name": "N_POST_POLLS",
        "sql": `CREATE TABLE n_post_polls (
poll_id NUMBER(19) PRIMARY KEY,
post_id NUMBER(15),
group_post_id NUMBER(19),
allow_multiple NUMBER(1) NOT NULL,
closes_at TIMESTAMP NOT NULL,
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT uk_post_poll_post UNIQUE (post_id),
CONSTRAINT uk_post_poll_group_post UNIQUE (group_post_id),
CONSTRAINT fk_post_poll_post FOREIGN KEY (post_id) REFERENCES n_posts(post_id) ON DELETE CASCADE,
CONSTRAINT fk_post_poll_group_post FOREIGN KEY (group_post_id) REFERENCES n_group_posts(post_id) ON DELETE CASCADE,
CONSTRAINT ck_post_poll_scope CHECK ((post_id IS NOT NULL AND group_post_id IS NULL) OR (post_id IS NULL AND group_post_id IS NOT NULL)),
CONSTRAINT ck_post_poll_multiple CHECK (allow_multiple IN (0, 1))
)`
      },
      {
        "id": "t22-post-poll-options",
        "kind": "table",
        "name": "N_POST_POLL_OPTIONS",
        "sql": `CREATE TABLE n_post_poll_options (
poll_id NUMBER(19) NOT NULL,
option_id NUMBER(2) NOT NULL,
option_text VARCHAR2(240 CHAR) NOT NULL,
CONSTRAINT pk_post_poll_options PRIMARY KEY (poll_id, option_id),
CONSTRAINT fk_post_poll_options_poll FOREIGN KEY (poll_id) REFERENCES n_post_polls(poll_id) ON DELETE CASCADE,
CONSTRAINT ck_post_poll_option_id CHECK (option_id BETWEEN 1 AND 6)
)`
      },
      {
        "id": "t22-post-poll-ballots",
        "kind": "table",
        "name": "N_POST_POLL_BALLOTS",
        "sql": `CREATE TABLE n_post_poll_ballots (
poll_id NUMBER(19) NOT NULL,
user_id NUMBER(10) NOT NULL,
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT pk_post_poll_ballots PRIMARY KEY (poll_id, user_id),
CONSTRAINT fk_post_poll_ballot_poll FOREIGN KEY (poll_id) REFERENCES n_post_polls(poll_id) ON DELETE CASCADE,
CONSTRAINT fk_post_poll_ballot_user FOREIGN KEY (user_id) REFERENCES n_users(user_id) ON DELETE CASCADE
)`
      },
      {
        "id": "t22-post-poll-votes",
        "kind": "table",
        "name": "N_POST_POLL_VOTES",
        "sql": `CREATE TABLE n_post_poll_votes (
poll_id NUMBER(19) NOT NULL,
user_id NUMBER(10) NOT NULL,
option_id NUMBER(2) NOT NULL,
CONSTRAINT pk_post_poll_votes PRIMARY KEY (poll_id, user_id, option_id),
CONSTRAINT fk_post_poll_vote_ballot FOREIGN KEY (poll_id, user_id) REFERENCES n_post_poll_ballots(poll_id, user_id) ON DELETE CASCADE,
CONSTRAINT fk_post_poll_vote_option FOREIGN KEY (poll_id, option_id) REFERENCES n_post_poll_options(poll_id, option_id) ON DELETE CASCADE
)`
      },
      {
        "id": "t22-post-poll-sequence",
        "kind": "sequence",
        "name": "SEQ_POST_POLL_ID",
        "sql": `CREATE SEQUENCE seq_post_poll_id
START WITH 1 INCREMENT BY 1 NOCACHE NOCYCLE`,
        "targetTable": "N_POST_POLLS",
        "targetColumn": "POLL_ID"
      }
    ]
  },
  {
    "id": "post-drafts",
    "steps": [
      {
        "id": "t23-post-drafts",
        "kind": "table",
        "name": "N_POST_DRAFTS",
        "sql": `CREATE TABLE n_post_drafts (
draft_id NUMBER(19) PRIMARY KEY,
owner_id NUMBER(10) NOT NULL,
group_id NUMBER(19),
payload_json CLOB NOT NULL,
status VARCHAR2(12) NOT NULL,
scheduled_at TIMESTAMP,
published_post_id NUMBER(19),
last_error VARCHAR2(24),
updated_at TIMESTAMP NOT NULL,
CONSTRAINT fk_post_draft_owner FOREIGN KEY (owner_id) REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT ck_post_draft_status CHECK (status IN ('draft','scheduled','failed','published'))
)`
      },
      {
        "id": "t23-post-draft-sequence",
        "kind": "sequence",
        "name": "SEQ_POST_DRAFT_ID",
        "sql": `CREATE SEQUENCE seq_post_draft_id
START WITH 1 INCREMENT BY 1 NOCACHE NOCYCLE`,
        "targetTable": "N_POST_DRAFTS",
        "targetColumn": "DRAFT_ID"
      },
      {
        "id": "t23-post-draft-owner-index",
        "kind": "index",
        "name": "IDX_POST_DRAFT_OWNER",
        "sql": "CREATE INDEX idx_post_draft_owner ON n_post_drafts (owner_id, draft_id)"
      },
      {
        "id": "t23-post-draft-due-index",
        "kind": "index",
        "name": "IDX_POST_DRAFT_DUE",
        "sql": "CREATE INDEX idx_post_draft_due ON n_post_drafts (status, scheduled_at, draft_id)"
      }
    ]
  },
  {
    "id": "profile-pinned-post",
    "steps": [
      {
        "id": "t24-profile-pinned-post",
        "kind": "table",
        "name": "N_USER_PINNED_POSTS",
        "sql": `CREATE TABLE n_user_pinned_posts (
user_id NUMBER(10) PRIMARY KEY,
post_id NUMBER(15) NOT NULL,
CONSTRAINT fk_user_pin_owner FOREIGN KEY (user_id) REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT fk_user_pin_post FOREIGN KEY (post_id) REFERENCES n_posts(post_id) ON DELETE CASCADE
)`
      }
    ]
  },
  {
    "id": "post-markdown",
    "steps": [
      {
        "id": "t25-post-markdown",
        "kind": "table",
        "name": "N_POST_MARKDOWN",
        "sql": `CREATE TABLE n_post_markdown (
post_id NUMBER(15),
group_post_id NUMBER(19),
markdown_body CLOB NOT NULL,
CONSTRAINT uk_post_markdown_post UNIQUE (post_id),
CONSTRAINT uk_post_markdown_group UNIQUE (group_post_id),
CONSTRAINT fk_post_markdown_post FOREIGN KEY (post_id) REFERENCES n_posts(post_id) ON DELETE CASCADE,
CONSTRAINT fk_post_markdown_group FOREIGN KEY (group_post_id) REFERENCES n_group_posts(post_id) ON DELETE CASCADE,
CONSTRAINT ck_post_markdown_source CHECK ((post_id IS NOT NULL AND group_post_id IS NULL) OR (post_id IS NULL AND group_post_id IS NOT NULL))
)`
      }
    ]
  },
  {
    "id": "passkey-auth",
    "steps": [
      {
        "id": "t26-webauthn-credentials",
        "kind": "table",
        "name": "N_WEBAUTHN_CREDENTIALS",
        "sql": `CREATE TABLE n_webauthn_credentials (
credential_id VARCHAR2(1400) PRIMARY KEY,
user_id NUMBER(10) NOT NULL,
public_x VARCHAR2(43) NOT NULL,
public_y VARCHAR2(43) NOT NULL,
sign_count NUMBER(10) DEFAULT 0 NOT NULL,
backup_eligible NUMBER(1) DEFAULT 0 NOT NULL,
backed_up NUMBER(1) DEFAULT 0 NOT NULL,
label VARCHAR2(80 CHAR) NOT NULL,
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
last_used_at TIMESTAMP,
CONSTRAINT fk_webauthn_credential_user FOREIGN KEY (user_id) REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT ck_webauthn_sign_count CHECK (sign_count BETWEEN 0 AND 4294967295),
CONSTRAINT ck_webauthn_backup CHECK (backup_eligible IN (0,1) AND backed_up IN (0,1) AND backed_up <= backup_eligible)
)`
      },
      {
        "id": "t26-webauthn-credentials-owner",
        "kind": "index",
        "name": "IDX_WEBAUTHN_CRED_OWNER",
        "sql": "CREATE INDEX idx_webauthn_cred_owner ON n_webauthn_credentials (user_id, created_at)"
      },
      {
        "id": "t26-webauthn-challenges",
        "kind": "table",
        "name": "N_WEBAUTHN_CHALLENGES",
        "sql": `CREATE TABLE n_webauthn_challenges (
challenge_id VARCHAR2(43) PRIMARY KEY,
purpose VARCHAR2(12) NOT NULL,
issuer VARCHAR2(8) NOT NULL,
owner_user_id NUMBER(10),
owner_session_id VARCHAR2(128),
challenge VARCHAR2(256) NOT NULL,
engine_state VARCHAR2(4000),
expires_at TIMESTAMP NOT NULL,
CONSTRAINT fk_webauthn_challenge_user FOREIGN KEY (owner_user_id) REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT ck_webauthn_challenge_use CHECK ((purpose='register' AND owner_user_id IS NOT NULL AND owner_session_id IS NOT NULL) OR (purpose='login' AND owner_user_id IS NULL AND owner_session_id IS NULL))
)`
      },
      {
        "id": "t26-webauthn-challenges-expiry",
        "kind": "index",
        "name": "IDX_WEBAUTHN_CHALL_EXPIRY",
        "sql": "CREATE INDEX idx_webauthn_chall_expiry ON n_webauthn_challenges (expires_at)"
      }
    ]
  },
  {
    "id": "github-oauth",
    "steps": [
      {
        "id": "t27-github-oauth-links",
        "kind": "table",
        "name": "N_GITHUB_OAUTH_LINKS",
        "sql": `CREATE TABLE n_github_oauth_links (
github_user_id VARCHAR2(32) PRIMARY KEY,
user_id NUMBER(10) NOT NULL,
github_login VARCHAR2(80 CHAR) NOT NULL,
linked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT fk_github_oauth_link_user FOREIGN KEY (user_id) REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT uk_github_oauth_link_user UNIQUE (user_id)
)`
      },
      {
        "id": "t27-github-oauth-flows",
        "kind": "table",
        "name": "N_GITHUB_OAUTH_FLOWS",
        "sql": `CREATE TABLE n_github_oauth_flows (
flow_id VARCHAR2(43) PRIMARY KEY,
purpose VARCHAR2(8) NOT NULL,
owner_user_id NUMBER(10),
owner_session_id VARCHAR2(128),
state_hash VARCHAR2(64) NOT NULL,
flow_key_hash VARCHAR2(64) NOT NULL,
pkce_verifier VARCHAR2(43),
status VARCHAR2(12) NOT NULL,
github_user_id VARCHAR2(32),
github_login VARCHAR2(80 CHAR),
expires_at TIMESTAMP NOT NULL,
CONSTRAINT uk_github_oauth_flow_state UNIQUE (state_hash),
CONSTRAINT fk_github_oauth_flow_user FOREIGN KEY (owner_user_id) REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT ck_github_oauth_flow_owner CHECK ((purpose='link' AND owner_user_id IS NOT NULL AND owner_session_id IS NOT NULL) OR (purpose='login' AND owner_user_id IS NULL AND owner_session_id IS NULL)),
CONSTRAINT ck_github_oauth_flow_status CHECK (status IN ('pending','checking','verified','failed'))
)`
      },
      {
        "id": "t27-github-oauth-expiry",
        "kind": "index",
        "name": "IDX_GITHUB_OAUTH_FLOW_EXPIRY",
        "sql": "CREATE INDEX idx_github_oauth_flow_expiry ON n_github_oauth_flows (expires_at)"
      }
    ]
  },
  {
    "id": "global-search",
    "steps": [
      {
        "id": "b11-n-user-search-history",
        "kind": "table",
        "name": "N_USER_SEARCH_HISTORY",
        "sql": `CREATE TABLE n_user_search_history (
user_id NUMBER(10) NOT NULL,
normalized_query VARCHAR2(100 CHAR) NOT NULL,
display_query VARCHAR2(100 CHAR) NOT NULL,
updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT fk_user_search_history_user FOREIGN KEY (user_id) REFERENCES n_users(user_id) ON DELETE CASCADE
)`
      },
      {
        "id": "b11-uk-search-history-term",
        "kind": "index",
        "name": "UK_SEARCH_HISTORY_TERM",
        "sql": `CREATE UNIQUE INDEX uk_search_history_term ON n_user_search_history (user_id, normalized_query)`
      },
      {
        "id": "b11-idx-search-history-recent",
        "kind": "index",
        "name": "IDX_SEARCH_HISTORY_RECENT",
        "sql": `CREATE INDEX idx_search_history_recent ON n_user_search_history (user_id, updated_at DESC)`
      }
    ]
  },
  {
    "id": "media-multipart",
    "steps": [
      {
        "id": "b13-n-media-assets-blurhash",
        "kind": "column",
        "name": "N_MEDIA_ASSETS.BLURHASH",
        "sql": `ALTER TABLE n_media_assets ADD (blurhash VARCHAR2(28))`
      },
      {
        "id": "b13-n-media-assets-medium-storage-key",
        "kind": "column",
        "name": "N_MEDIA_ASSETS.MEDIUM_STORAGE_KEY",
        "sql": `ALTER TABLE n_media_assets ADD (medium_storage_key VARCHAR2(500))`
      },
      {
        "id": "b13-n-media-upload-sessions",
        "kind": "table",
        "name": "N_MEDIA_UPLOAD_SESSIONS",
        "sql": `CREATE TABLE n_media_upload_sessions (
upload_id VARCHAR2(36) PRIMARY KEY,
owner_id NUMBER(10) NOT NULL,
access_scope VARCHAR2(16) NOT NULL,
file_name VARCHAR2(255) NOT NULL,
mime_type VARCHAR2(100) NOT NULL,
expected_size NUMBER(15) NOT NULL,
expected_sha256 VARCHAR2(64) NOT NULL,
alt_text VARCHAR2(500),
description VARCHAR2(1000),
store_id VARCHAR2(255) NOT NULL,
staging_key VARCHAR2(500) NOT NULL,
provider_upload_id VARCHAR2(2048) NOT NULL,
state VARCHAR2(16) NOT NULL,
receipt_sha256 VARCHAR2(64),
media_id NUMBER(15) NOT NULL,
expires_at TIMESTAMP NOT NULL,
lease_until TIMESTAMP,
lease_epoch NUMBER(15) DEFAULT 0 NOT NULL,
CONSTRAINT fk_upload_session_owner FOREIGN KEY (owner_id) REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT uk_upload_session_media UNIQUE (media_id),
CONSTRAINT ck_upload_session_state CHECK (state IN ('open','verifying','complete','rejected','expired')),
CONSTRAINT ck_upload_session_scope CHECK (access_scope IN ('public','post','chat'))
)`
      },
      {
        "id": "b13-idx-upload-session-expiry",
        "kind": "index",
        "name": "IDX_UPLOAD_SESSION_EXPIRY",
        "sql": `CREATE INDEX idx_upload_session_expiry ON n_media_upload_sessions (state, expires_at)`
      },
      {
        "id": "b13-n-media-delete-outbox",
        "kind": "table",
        "name": "N_MEDIA_DELETE_OUTBOX",
        "sql": `CREATE TABLE n_media_delete_outbox (
media_id NUMBER(15) NOT NULL,
object_role VARCHAR2(16) NOT NULL,
owner_id NUMBER(10) NOT NULL,
store_kind VARCHAR2(8) NOT NULL,
store_id VARCHAR2(64) NOT NULL,
object_key VARCHAR2(500) NOT NULL,
identity_kind VARCHAR2(16) NOT NULL,
identity_value VARCHAR2(1024) NOT NULL,
state VARCHAR2(16) DEFAULT 'pending' NOT NULL,
lease_epoch NUMBER(15) DEFAULT 0 NOT NULL,
next_attempt_at TIMESTAMP NOT NULL,
lease_until TIMESTAMP,
CONSTRAINT pk_media_delete_outbox PRIMARY KEY (media_id, object_role),
CONSTRAINT ck_mdo_role CHECK (object_role IN ('original','thumb','medium')),
CONSTRAINT ck_mdo_store CHECK (store_kind IN ('local','s3')),
CONSTRAINT ck_mdo_identity CHECK (identity_kind IN ('s3-version','fenced-sha256')),
CONSTRAINT ck_mdo_state CHECK (state IN ('pending','claimed','held','done'))
)`
      },
      {
        "id": "b13-idx-media-delete-retry",
        "kind": "index",
        "name": "IDX_MEDIA_DELETE_RETRY",
        "sql": `CREATE INDEX idx_media_delete_retry ON n_media_delete_outbox (state, next_attempt_at)`
      }
    ]
  },
  {
    "id": "bookmark-collections",
    "steps": [
      {
        "id": "t28-bookmark-collections",
        "kind": "table",
        "name": "N_BOOKMARK_COLLECTIONS",
        "sql": `CREATE TABLE n_bookmark_collections (
collection_id NUMBER(19) PRIMARY KEY,
owner_id NUMBER(10) NOT NULL,
name VARCHAR2(40 CHAR) NOT NULL,
description VARCHAR2(160 CHAR),
icon_key VARCHAR2(24) DEFAULT 'bookmark' NOT NULL,
sort_order NUMBER(10) DEFAULT 0 NOT NULL,
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT fk_bm_coll_owner FOREIGN KEY (owner_id) REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT ck_bm_coll_icon CHECK (icon_key IN ('bookmark','sparkles','code','book','heart','folder')),
CONSTRAINT uk_bm_coll_owner_name UNIQUE (owner_id, name)
)`
      },
      {
        "id": "t28-bookmark-collection-items",
        "kind": "table",
        "name": "N_BOOKMARK_COLLECTION_ITEMS",
        "sql": `CREATE TABLE n_bookmark_collection_items (
collection_id NUMBER(19) NOT NULL,
post_id NUMBER(15) NOT NULL,
owner_id NUMBER(10) NOT NULL,
added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT pk_bm_coll_item PRIMARY KEY (collection_id, post_id),
CONSTRAINT fk_bm_item_coll FOREIGN KEY (collection_id) REFERENCES n_bookmark_collections(collection_id) ON DELETE CASCADE,
CONSTRAINT fk_bm_item_post FOREIGN KEY (post_id) REFERENCES n_posts(post_id) ON DELETE CASCADE,
CONSTRAINT fk_bm_item_owner FOREIGN KEY (owner_id) REFERENCES n_users(user_id) ON DELETE CASCADE
)`
      },
      {
        "id": "t28-bookmark-collection-sequence",
        "kind": "sequence",
        "name": "SEQ_BOOKMARK_COLLECTION_ID",
        "targetTable": "N_BOOKMARK_COLLECTIONS",
        "targetColumn": "COLLECTION_ID",
        "sql": "CREATE SEQUENCE seq_bookmark_collection_id START WITH 1 INCREMENT BY 1 NOCACHE NOCYCLE"
      },
      {
        "id": "t28-bm-coll-owner-idx",
        "kind": "index",
        "name": "IDX_BM_COLL_OWNER",
        "sql": "CREATE INDEX idx_bm_coll_owner ON n_bookmark_collections (owner_id, sort_order, collection_id)"
      },
      {
        "id": "t28-bm-item-owner-post-idx",
        "kind": "index",
        "name": "IDX_BM_ITEM_OWNER_POST",
        "sql": "CREATE INDEX idx_bm_item_owner_post ON n_bookmark_collection_items (owner_id, post_id, collection_id)"
      }
    ]
  },
  {
    "id": "post-revisions",
    "steps": [
      {
        "id": "b21-post-revision-seq",
        "kind": "column",
        "name": "N_POSTS.POST_REVISION_SEQ",
        "sql": `ALTER TABLE n_posts ADD (post_revision_seq NUMBER(15) DEFAULT 0 NOT NULL)`
      },
      {
        "id": "b21-post-revisions",
        "kind": "table",
        "name": "N_POST_REVISIONS",
        "sql": `CREATE TABLE n_post_revisions (
post_id NUMBER(15) NOT NULL,
revision_no NUMBER(15) NOT NULL,
content CLOB,
markdown CLOB,
archived_at TIMESTAMP NOT NULL,
CONSTRAINT pk_post_revisions PRIMARY KEY (post_id, revision_no),
CONSTRAINT fk_post_revisions_post FOREIGN KEY (post_id) REFERENCES n_posts(post_id) ON DELETE CASCADE
)`
      },
      {
        "id": "b21-post-revisions-expiry",
        "kind": "index",
        "name": "IDX_POST_REVISIONS_EXPIRY",
        "sql": `CREATE INDEX idx_post_revisions_expiry ON n_post_revisions (archived_at, post_id, revision_no)`
      }
    ]
  },
  {
    "id": "chat-threads",
    "steps": [
      {
        "id": "b22-chat-thread-root",
        "kind": "column",
        "name": "THREAD_ROOT_ID",
        "sql": `ALTER TABLE n_chat_messages ADD (
thread_root_id NUMBER(19),
CONSTRAINT fk_b22_thread_root FOREIGN KEY (thread_root_id) REFERENCES n_chat_messages(message_id) ON DELETE CASCADE,
CONSTRAINT ck_b22_thread_self CHECK (thread_root_id IS NULL OR thread_root_id <> message_id)
)`
      },
      {
        "id": "b22-chat-thread-roster",
        "kind": "index",
        "name": "IDX_B22_THREAD_ROSTER",
        "sql": `CREATE INDEX idx_b22_thread_roster ON n_chat_messages (thread_root_id, channel_id, created_at, message_id)`
      }
    ]
  },
  {
    "id": "call-history",
    "steps": [
      {
        "id": "b22-call-history",
        "kind": "table",
        "name": "N_CALL_HISTORY",
        "sql": `CREATE TABLE n_call_history (
call_id VARCHAR2(36) PRIMARY KEY,
conversation_id NUMBER(19) NOT NULL,
caller_id NUMBER(10) NOT NULL,
callee_id NUMBER(10) NOT NULL,
call_mode VARCHAR2(5) NOT NULL,
outcome VARCHAR2(12) NOT NULL,
invited_at TIMESTAMP NOT NULL,
answered_at TIMESTAMP,
ended_at TIMESTAMP NOT NULL,
CONSTRAINT fk_b22_call_conversation FOREIGN KEY (conversation_id) REFERENCES n_direct_conversations(conversation_id) ON DELETE CASCADE,
CONSTRAINT ck_b22_call_pair CHECK (caller_id <> callee_id),
CONSTRAINT ck_b22_call_mode CHECK (call_mode IN ('voice','video')),
CONSTRAINT ck_b22_call_outcome CHECK (outcome IN ('completed','declined','canceled','missed','disconnected')),
CONSTRAINT ck_b22_call_times CHECK (ended_at >= invited_at AND (answered_at IS NULL OR (answered_at >= invited_at AND answered_at <= ended_at)))
)`
      },
      {
        "id": "b22-call-history-caller",
        "kind": "index",
        "name": "IDX_B22_CALL_CALLER",
        "sql": `CREATE INDEX idx_b22_call_caller ON n_call_history (caller_id, ended_at, call_id)`
      },
      {
        "id": "b22-call-history-callee",
        "kind": "index",
        "name": "IDX_B22_CALL_CALLEE",
        "sql": `CREATE INDEX idx_b22_call_callee ON n_call_history (callee_id, ended_at, call_id)`
      },
      {
        "id": "b22-call-history-expiry",
        "kind": "index",
        "name": "IDX_B22_CALL_EXPIRY",
        "sql": `CREATE INDEX idx_b22_call_expiry ON n_call_history (ended_at, call_id)`
      },
      {
        "id": "b22-call-replay-suppression",
        "kind": "table",
        "name": "N_CALL_REPLAY_SUPPRESSION",
        "sql": `CREATE TABLE n_call_replay_suppression (
call_id VARCHAR2(36) PRIMARY KEY,
reject_until TIMESTAMP NOT NULL
)`
      },
      {
        "id": "b22-call-replay-suppression-expiry",
        "kind": "index",
        "name": "IDX_B22_CALL_REPLAY_EXPIRY",
        "sql": `CREATE INDEX idx_b22_call_replay_expiry ON n_call_replay_suppression (reject_until, call_id)`
      }
    ]
  },
  {
    "id": "group-knowledge-docs",
    "steps": [
      {
        "id": "b23-group-knowledge-doc-table-v1",
        "kind": "table",
        "name": "N_GROUP_KNOWLEDGE_DOCS",
        "sql": `CREATE TABLE n_group_knowledge_docs (
doc_id NUMBER(15) NOT NULL,
group_id NUMBER(19) NOT NULL,
title VARCHAR2(256) NOT NULL,
content CLOB NOT NULL,
revision NUMBER(15) DEFAULT 1 NOT NULL,
created_at TIMESTAMP NOT NULL,
updated_at TIMESTAMP NOT NULL,
CONSTRAINT pk_group_knowledge_docs PRIMARY KEY (doc_id),
CONSTRAINT fk_group_knowledge_docs_group FOREIGN KEY (group_id) REFERENCES n_groups(group_id) ON DELETE CASCADE,
CONSTRAINT ck_group_knowledge_doc_id CHECK (doc_id BETWEEN 1 AND 999999999999999),
CONSTRAINT ck_group_knowledge_doc_rev CHECK (revision BETWEEN 1 AND 999999999999999)
)`
      },
      {
        "id": "b23-group-knowledge-doc-sequence-v1",
        "kind": "sequence",
        "name": "SEQ_GROUP_KNOWLEDGE_DOCS",
        "targetTable": "N_GROUP_KNOWLEDGE_DOCS",
        "targetColumn": "DOC_ID",
        "sql": `CREATE SEQUENCE seq_group_knowledge_docs START WITH 1 INCREMENT BY 1 MAXVALUE 999999999999999 NOCYCLE CACHE 20`
      },
      {
        "id": "b23-group-knowledge-doc-list-v1",
        "kind": "index",
        "name": "IX_GROUP_KNOWLEDGE_DOC_LIST",
        "sql": `CREATE INDEX ix_group_knowledge_doc_list ON n_group_knowledge_docs (group_id ASC, doc_id DESC)`
      }
    ]
  },
  {
    "id": "ui-preferences",
    "steps": [
      {
        "id": "w4-ui-preferences-table-v1",
        "kind": "table",
        "name": "N_USER_UI_PREFERENCES",
        "sql": `CREATE TABLE n_user_ui_preferences (
user_id NUMBER(10) NOT NULL,
theme_mode VARCHAR2(16) DEFAULT 'system' NOT NULL,
font_size VARCHAR2(16) DEFAULT 'normal' NOT NULL,
compact_mode NUMBER(1) DEFAULT 0 NOT NULL,
motion_feel VARCHAR2(16) DEFAULT 'silky' NOT NULL,
glass_intensity VARCHAR2(16) DEFAULT 'standard' NOT NULL,
updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT pk_user_ui_preferences PRIMARY KEY (user_id),
CONSTRAINT fk_user_ui_preferences_user FOREIGN KEY (user_id) REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT ck_ui_pref_theme CHECK (theme_mode IN ('light','dark','system')),
CONSTRAINT ck_ui_pref_font CHECK (font_size IN ('small','normal','large')),
CONSTRAINT ck_ui_pref_compact CHECK (compact_mode IN (0,1)),
CONSTRAINT ck_ui_pref_motion CHECK (motion_feel IN ('crisp','silky','springy')),
CONSTRAINT ck_ui_pref_glass CHECK (glass_intensity IN ('standard','subtle'))
)`
      }
    ]
  },
  {
    "id": "group-post-bookmarks",
    "steps": [
      {
        "id": "w4-group-post-bookmarks-table-v1",
        "kind": "table",
        "name": "N_GROUP_POST_BOOKMARKS",
        "sql": `CREATE TABLE n_group_post_bookmarks (
user_id NUMBER(10) NOT NULL,
group_id NUMBER(19) NOT NULL,
post_id NUMBER(19) NOT NULL,
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT pk_group_post_bookmarks PRIMARY KEY (user_id, post_id),
CONSTRAINT fk_group_post_bookmarks_user FOREIGN KEY (user_id) REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT fk_group_post_bookmarks_group FOREIGN KEY (group_id) REFERENCES n_groups(group_id) ON DELETE CASCADE,
CONSTRAINT fk_group_post_bookmarks_post FOREIGN KEY (post_id) REFERENCES n_group_posts(post_id) ON DELETE CASCADE
)`
      },
      {
        "id": "w4-group-post-bookmarks-user-idx-v1",
        "kind": "index",
        "name": "IDX_GROUP_POST_BOOKMARKS_USER",
        "sql": `CREATE INDEX idx_group_post_bookmarks_user ON n_group_post_bookmarks (user_id ASC, created_at DESC, post_id DESC)`
      },
      {
        "id": "w4-group-post-bookmarks-group-idx-v1",
        "kind": "index",
        "name": "IDX_GROUP_POST_BOOKMARKS_GROUP",
        "sql": `CREATE INDEX idx_group_post_bookmarks_group ON n_group_post_bookmarks (group_id ASC, post_id ASC)`
      }
    ]
  },
  {
    "id": "user-feedback",
    "steps": [
      {
        "id": "w4-user-feedback-table-v1",
        "kind": "table",
        "name": "N_USER_FEEDBACK",
        "sql": `CREATE TABLE n_user_feedback (
feedback_id NUMBER(19) NOT NULL,
user_id NUMBER(10) NOT NULL,
category VARCHAR2(24) DEFAULT 'other' NOT NULL,
subject VARCHAR2(120 CHAR) NOT NULL,
message CLOB NOT NULL,
page_path VARCHAR2(255),
client_platform VARCHAR2(24) DEFAULT 'web' NOT NULL,
status VARCHAR2(24) DEFAULT 'open' NOT NULL,
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT pk_user_feedback PRIMARY KEY (feedback_id),
CONSTRAINT fk_user_feedback_user FOREIGN KEY (user_id) REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT ck_user_feedback_category CHECK (category IN ('bug','feature','ux','other')),
CONSTRAINT ck_user_feedback_platform CHECK (client_platform IN ('web','flutter','api')),
CONSTRAINT ck_user_feedback_status CHECK (status IN ('open','acknowledged','resolved'))
)`
      },
      {
        "id": "w4-user-feedback-seq-v1",
        "kind": "sequence",
        "name": "SEQ_USER_FEEDBACK",
        "targetTable": "N_USER_FEEDBACK",
        "targetColumn": "FEEDBACK_ID",
        "sql": `CREATE SEQUENCE seq_user_feedback START WITH 1 INCREMENT BY 1 MAXVALUE 999999999999999 NOCYCLE CACHE 20`
      },
      {
        "id": "w4-user-feedback-user-idx-v1",
        "kind": "index",
        "name": "IDX_USER_FEEDBACK_USER",
        "sql": `CREATE INDEX idx_user_feedback_user ON n_user_feedback (user_id ASC, created_at DESC, feedback_id DESC)`
      }
    ]
  },
  {
    "id": "b31-persistence",
    "steps": [
      {
        "id": "w4-b31-user-lists-table-v1",
        "kind": "table",
        "name": "N_USER_LISTS",
        "sql": `CREATE TABLE n_user_lists (
list_id NUMBER(19) NOT NULL,
owner_id NUMBER(10) NOT NULL,
name VARCHAR2(64 CHAR) NOT NULL,
description VARCHAR2(256 CHAR),
visibility VARCHAR2(16) DEFAULT 'private' NOT NULL,
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT pk_user_lists PRIMARY KEY (list_id),
CONSTRAINT fk_user_lists_owner FOREIGN KEY (owner_id) REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT ck_user_lists_visibility CHECK (visibility IN ('public','private'))
)`
      },
      {
        "id": "w4-b31-user-lists-seq-v1",
        "kind": "sequence",
        "name": "SEQ_USER_LISTS",
        "targetTable": "N_USER_LISTS",
        "targetColumn": "LIST_ID",
        "sql": `CREATE SEQUENCE seq_user_lists START WITH 1 INCREMENT BY 1 MAXVALUE 999999999999999 NOCYCLE CACHE 20`
      },
      {
        "id": "w4-b31-user-lists-owner-idx-v1",
        "kind": "index",
        "name": "IDX_USER_LISTS_OWNER",
        "sql": `CREATE INDEX idx_user_lists_owner ON n_user_lists (owner_id ASC, list_id ASC)`
      },
      {
        "id": "w4-b31-user-list-members-table-v1",
        "kind": "table",
        "name": "N_USER_LIST_MEMBERS",
        "sql": `CREATE TABLE n_user_list_members (
list_id NUMBER(19) NOT NULL,
member_user_id NUMBER(10) NOT NULL,
added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT pk_user_list_members PRIMARY KEY (list_id, member_user_id),
CONSTRAINT fk_user_list_members_list FOREIGN KEY (list_id) REFERENCES n_user_lists(list_id) ON DELETE CASCADE,
CONSTRAINT fk_user_list_members_user FOREIGN KEY (member_user_id) REFERENCES n_users(user_id) ON DELETE CASCADE
)`
      },
      {
        "id": "w4-b31-post-threads-table-v1",
        "kind": "table",
        "name": "N_POST_THREADS",
        "sql": `CREATE TABLE n_post_threads (
post_id NUMBER(19) NOT NULL,
thread_id NUMBER(19) NOT NULL,
thread_position NUMBER(10) NOT NULL,
author_id NUMBER(10) NOT NULL,
content CLOB NOT NULL,
visibility VARCHAR2(16) DEFAULT 'public' NOT NULL,
is_deleted NUMBER(1) DEFAULT 0 NOT NULL,
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT pk_post_threads PRIMARY KEY (post_id),
CONSTRAINT fk_post_threads_author FOREIGN KEY (author_id) REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT uq_post_threads_pos UNIQUE (thread_id, thread_position),
CONSTRAINT ck_post_threads_visibility CHECK (visibility IN ('public','followers','private')),
CONSTRAINT ck_post_threads_deleted CHECK (is_deleted IN (0,1))
)`
      },
      {
        "id": "w4-b31-post-threads-post-seq-v1",
        "kind": "sequence",
        "name": "SEQ_POST_THREADS_POST",
        "targetTable": "N_POST_THREADS",
        "targetColumn": "POST_ID",
        "sql": `CREATE SEQUENCE seq_post_threads_post START WITH 1 INCREMENT BY 1 MAXVALUE 999999999999999 NOCYCLE CACHE 20`
      },
      {
        "id": "w4-b31-post-threads-group-seq-v1",
        "kind": "sequence",
        "name": "SEQ_POST_THREADS_GROUP",
        "targetTable": "N_POST_THREADS",
        "targetColumn": "THREAD_ID",
        "sql": `CREATE SEQUENCE seq_post_threads_group START WITH 1 INCREMENT BY 1 MAXVALUE 999999999999999 NOCYCLE CACHE 20`
      },
      {
        "id": "w4-b31-post-threads-author-idx-v1",
        "kind": "index",
        "name": "IDX_POST_THREADS_AUTHOR",
        "sql": `CREATE INDEX idx_post_threads_author ON n_post_threads (author_id ASC, post_id DESC)`
      },
      {
        "id": "w4-b31-user-notif-prefs-table-v1",
        "kind": "table",
        "name": "N_USER_NOTIF_PREFS",
        "sql": `CREATE TABLE n_user_notif_prefs (
user_id NUMBER(10) NOT NULL,
mentions NUMBER(1) DEFAULT 1 NOT NULL,
replies NUMBER(1) DEFAULT 1 NOT NULL,
likes NUMBER(1) DEFAULT 1 NOT NULL,
follows NUMBER(1) DEFAULT 1 NOT NULL,
direct_messages NUMBER(1) DEFAULT 1 NOT NULL,
group_events NUMBER(1) DEFAULT 1 NOT NULL,
push_enabled NUMBER(1) DEFAULT 1 NOT NULL,
quiet_hours_enabled NUMBER(1) DEFAULT 0 NOT NULL,
quiet_start VARCHAR2(5) DEFAULT '22:00' NOT NULL,
quiet_end VARCHAR2(5) DEFAULT '07:00' NOT NULL,
timezone VARCHAR2(64) DEFAULT 'UTC' NOT NULL,
updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT pk_user_notif_prefs PRIMARY KEY (user_id),
CONSTRAINT fk_user_notif_prefs_user FOREIGN KEY (user_id) REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT ck_user_notif_mentions CHECK (mentions IN (0,1)),
CONSTRAINT ck_user_notif_replies CHECK (replies IN (0,1)),
CONSTRAINT ck_user_notif_likes CHECK (likes IN (0,1)),
CONSTRAINT ck_user_notif_follows CHECK (follows IN (0,1)),
CONSTRAINT ck_user_notif_dm CHECK (direct_messages IN (0,1)),
CONSTRAINT ck_user_notif_group CHECK (group_events IN (0,1)),
CONSTRAINT ck_user_notif_push CHECK (push_enabled IN (0,1)),
CONSTRAINT ck_user_notif_quiet CHECK (quiet_hours_enabled IN (0,1))
)`
      },
      {
        "id": "w4-b31-push-subscriptions-table-v1",
        "kind": "table",
        "name": "N_PUSH_SUBSCRIPTIONS",
        "sql": `CREATE TABLE n_push_subscriptions (
subscription_id VARCHAR2(64) NOT NULL,
user_id NUMBER(10) NOT NULL,
endpoint VARCHAR2(2048) NOT NULL,
p256dh VARCHAR2(256) NOT NULL,
auth_secret VARCHAR2(128) NOT NULL,
user_agent VARCHAR2(256),
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
CONSTRAINT pk_push_subscriptions PRIMARY KEY (subscription_id),
CONSTRAINT fk_push_subscriptions_user FOREIGN KEY (user_id) REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT uq_push_sub_user_ep UNIQUE (user_id, endpoint)
)`
      },
      {
        "id": "w4-b31-push-subscriptions-user-idx-v1",
        "kind": "index",
        "name": "IDX_PUSH_SUBSCRIPTIONS_USER",
        "sql": `CREATE INDEX idx_push_subscriptions_user ON n_push_subscriptions (user_id ASC, created_at ASC)`
      },
      {
        "id": "w4-b31-account-export-jobs-table-v1",
        "kind": "table",
        "name": "N_ACCOUNT_EXPORT_JOBS",
        "sql": `CREATE TABLE n_account_export_jobs (
job_id VARCHAR2(64) NOT NULL,
user_id NUMBER(10) NOT NULL,
export_format VARCHAR2(16) NOT NULL,
status VARCHAR2(16) NOT NULL,
content_type VARCHAR2(128) DEFAULT 'application/octet-stream' NOT NULL,
artifact_bytes NUMBER(19),
payload_base64 CLOB,
created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL,
expires_at TIMESTAMP NOT NULL,
CONSTRAINT pk_account_export_jobs PRIMARY KEY (job_id),
CONSTRAINT fk_account_export_jobs_user FOREIGN KEY (user_id) REFERENCES n_users(user_id) ON DELETE CASCADE,
CONSTRAINT ck_export_jobs_format CHECK (export_format IN ('json','markdown','zip')),
CONSTRAINT ck_export_jobs_status CHECK (status IN ('pending','running','ready','expired'))
)`
      },
      {
        "id": "w4-b31-account-export-jobs-user-idx-v1",
        "kind": "index",
        "name": "IDX_ACCOUNT_EXPORT_JOBS_USER",
        "sql": `CREATE INDEX idx_account_export_jobs_user ON n_account_export_jobs (user_id ASC, created_at DESC)`
      },
      {
        "id": "a08-push-endpoint-unique-v1",
        "kind": "index",
        "name": "UQ_PUSH_ENDPOINT",
        "sql": `CREATE UNIQUE INDEX uq_push_endpoint ON n_push_subscriptions (endpoint ASC)`
      },
      {
        "id": "p4-d1-export-attempt-count-v1",
        "kind": "column",
        "name": "N_ACCOUNT_EXPORT_JOBS.ATTEMPT_COUNT",
        "sql": `ALTER TABLE n_account_export_jobs ADD (attempt_count NUMBER(10) DEFAULT 0 NOT NULL)`
      },
      {
        "id": "p4-d1-export-last-error-code-v1",
        "kind": "column",
        "name": "N_ACCOUNT_EXPORT_JOBS.LAST_ERROR_CODE",
        "sql": `ALTER TABLE n_account_export_jobs ADD (last_error_code VARCHAR2(64))`
      },
      {
        "id": "p4-d1-export-failed-at-v1",
        "kind": "column",
        "name": "N_ACCOUNT_EXPORT_JOBS.FAILED_AT",
        "sql": `ALTER TABLE n_account_export_jobs ADD (failed_at TIMESTAMP)`
      },
      {
        "id": "p4-d1-export-status-failed-v1",
        "kind": "constraint",
        "name": "CK_EXPORT_JOBS_STATUS",
        "previousExpression": "status IN ('pending','running','ready','expired')",
        "sql": `ALTER TABLE n_account_export_jobs ADD CONSTRAINT ck_export_jobs_status CHECK (status IN ('pending','running','ready','expired','failed')) ENABLE VALIDATE`
      }
    ]
  },
  {
    "id": "knowledge-index-outbox",
    "steps": [
      {
        "id": "p4-d2-knowledge-index-outbox-table-v1",
        "kind": "table",
        "name": "N_KNOWLEDGE_INDEX_OUTBOX",
        "sql": `CREATE TABLE n_knowledge_index_outbox (
event_id VARCHAR2(64) NOT NULL,
group_id NUMBER(19) NOT NULL,
doc_id NUMBER(15) NOT NULL,
revision NUMBER(15) NOT NULL,
op VARCHAR2(8) NOT NULL,
version_digest VARCHAR2(64) NOT NULL,
status VARCHAR2(16) DEFAULT 'pending' NOT NULL,
attempt_count NUMBER(10) DEFAULT 0 NOT NULL,
next_attempt_at TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
lease_until TIMESTAMP,
last_error_code VARCHAR2(64),
created_at TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
updated_at TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
CONSTRAINT pk_knowledge_index_outbox PRIMARY KEY (event_id),
CONSTRAINT ck_kio_op CHECK (op IN ('upsert','delete')),
CONSTRAINT ck_kio_status CHECK (status IN ('pending','claimed','done','dead')),
CONSTRAINT ck_kio_attempts CHECK (attempt_count >= 0),
CONSTRAINT ck_kio_revision CHECK (revision BETWEEN 1 AND 999999999999999),
CONSTRAINT ck_kio_digest CHECK (REGEXP_LIKE(version_digest, '^[0-9a-f]{64}$', 'c'))
)`
      },
      {
        "id": "p4-d2-knowledge-due-idx-v1",
        "kind": "index",
        "name": "IX_KIO_DUE",
        "sql": `CREATE INDEX ix_kio_due ON n_knowledge_index_outbox (status ASC, next_attempt_at ASC, created_at ASC, event_id ASC)`
      },
      {
        "id": "p4-d2-knowledge-lease-idx-v1",
        "kind": "index",
        "name": "IX_KIO_LEASE",
        "sql": `CREATE INDEX ix_kio_lease ON n_knowledge_index_outbox (status ASC, lease_until ASC, created_at ASC, event_id ASC)`
      }
    ]
  },
  {
    "id": "push-delivery",
    "steps": [
      {
        "id": "p4-d3-push-platform-v1",
        "kind": "column",
        "name": "N_PUSH_SUBSCRIPTIONS.PLATFORM",
        "sql": `ALTER TABLE n_push_subscriptions ADD (platform VARCHAR2(16) DEFAULT 'web_push' NOT NULL CHECK (platform IN ('web_push','fcm','apns')))`
      },
      {
        "id": "p4-d3-push-device-token-v1",
        "kind": "column",
        "name": "N_PUSH_SUBSCRIPTIONS.DEVICE_TOKEN",
        "sql": `ALTER TABLE n_push_subscriptions ADD (device_token VARCHAR2(4000 BYTE))`
      },
      {
        "id": "p4-d3-push-device-unique-v1",
        "kind": "index",
        "name": "UQ_PUSH_DEVICE_TOKEN",
        "sql": `CREATE UNIQUE INDEX uq_push_device_token ON n_push_subscriptions (device_token ASC)`
      },
      {
        "id": "p4-d3-push-delivery-outbox-table-v1",
        "kind": "table",
        "name": "N_PUSH_DELIVERY_OUTBOX",
        "sql": `CREATE TABLE n_push_delivery_outbox (
delivery_id VARCHAR2(64) DEFAULT RAWTOHEX(SYS_GUID()) NOT NULL,
notification_id NUMBER(15) NOT NULL,
user_id NUMBER(10) NOT NULL,
subscription_id VARCHAR2(64) NOT NULL,
status VARCHAR2(16) DEFAULT 'pending' NOT NULL,
attempt_count NUMBER(10) DEFAULT 0 NOT NULL,
next_attempt_at TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
lease_until TIMESTAMP,
expires_at TIMESTAMP NOT NULL,
last_error_code VARCHAR2(64),
created_at TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
updated_at TIMESTAMP DEFAULT SYS_EXTRACT_UTC(SYSTIMESTAMP) NOT NULL,
CONSTRAINT pk_push_delivery_outbox PRIMARY KEY (delivery_id),
CONSTRAINT uq_push_delivery_target UNIQUE (notification_id, user_id, subscription_id),
CONSTRAINT ck_pdo_status CHECK (status IN ('pending','claimed','sent','dropped','dead')),
CONSTRAINT ck_pdo_attempts CHECK (attempt_count >= 0)
)`
      },
      {
        "id": "p4-d3-push-due-idx-v1",
        "kind": "index",
        "name": "IX_PDO_DUE",
        "sql": `CREATE INDEX ix_pdo_due ON n_push_delivery_outbox (status ASC, next_attempt_at ASC)`
      },
      {
        "id": "p4-d3-push-lease-idx-v1",
        "kind": "index",
        "name": "IX_PDO_LEASE",
        "sql": `CREATE INDEX ix_pdo_lease ON n_push_delivery_outbox (status ASC, lease_until ASC)`
      },
      {
        "id": "p4-d3-push-expiry-idx-v1",
        "kind": "index",
        "name": "IX_PDO_EXPIRY",
        "sql": `CREATE INDEX ix_pdo_expiry ON n_push_delivery_outbox (status ASC, expires_at ASC)`
      }
    ]
  }
];
definitions.find(feature => feature.id === 'moderation').steps.push(...moderationSettings.map(setting => ({
  kind: 'seed', name: setting.key, id: 't13-moderation-setting-' + setting.key, setting
})));
export const schemaFeatures = freeze(definitions);
