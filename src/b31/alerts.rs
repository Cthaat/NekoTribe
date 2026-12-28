use super::push_prefs::{is_in_quiet_hours, NotificationPrefs};
use crate::{
    auth::session_repository::{row_number, row_text},
    db::{oracle::{BindMap, DbError}, row::DbRow, value::DbValue},
    direct_history::query,
};
use chrono::{DateTime, Utc};

pub(crate) const LEGACY: &str = "SELECT NVL(us.push_notification_enabled,1) AS push_notification_enabled,NVL(np.is_enabled,1) AS type_enabled FROM n_users u LEFT JOIN n_user_settings us ON us.user_id=u.user_id LEFT JOIN n_notification_preferences np ON np.user_id=u.user_id AND np.notification_type=:notification_type WHERE u.user_id=:user_id AND u.is_active=1";
pub(crate) const DELIVERY: &str = "SELECT NVL(us.push_notification_enabled,1) AS push_notification_enabled,NVL(np.is_enabled,1) AS type_enabled,p.user_id AS pref_owner,p.mentions,p.replies,p.likes,p.follows,
 p.direct_messages,p.group_events,p.push_enabled AS pref_push,p.quiet_hours_enabled,p.quiet_start,p.quiet_end,p.timezone
 FROM n_users u LEFT JOIN n_user_settings us ON us.user_id=u.user_id LEFT JOIN n_notification_preferences np ON np.user_id=u.user_id AND np.notification_type=:notification_type
 LEFT JOIN n_user_notif_prefs p ON p.user_id=u.user_id WHERE u.user_id=:user_id AND u.is_active=1";

// Retry the original storage gates when the optional preference table is unavailable.
// The fallback can authorize an inbox write, never a community alert.
pub(crate) fn read(
    conn: &oracle::Connection,
    user: i64,
    kind: &str,
) -> Result<(Vec<DbRow>, bool), DbError> {
    let binds = BindMap::from([
        ("user_id".into(), DbValue::I64(user)),
        ("notification_type".into(), DbValue::String(kind.into())),
    ]);
    match query(conn, DELIVERY, binds.clone()) {
        Ok(rows) => Ok((rows, true)),
        Err(_) => Ok((query(conn, LEGACY, binds)?, false)),
    }
}

pub(crate) fn channel(kind: &str) -> Option<&'static str> {
    match kind {
        "mention" => Some("MENTIONS"),
        "like" => Some("LIKES"),
        "comment" | "reply" => Some("REPLIES"),
        "follow" => Some("FOLLOWS"),
        "direct_message" => Some("DIRECT_MESSAGES"),
        "group_invite" | "group_post" | "group_comment" => Some("GROUP_EVENTS"),
        "retweet" => Some("PREF_PUSH"),
        _ => None,
    }
}

pub(crate) fn allows(
    row: &DbRow,
    user: i64,
    kind: &str,
    loaded: bool,
    now: DateTime<Utc>,
) -> bool {
    if row_number(row, "PUSH_NOTIFICATION_ENABLED") != 1 {
        return false;
    }
    let Some(column) = channel(kind) else {
        return true;
    };
    if !loaded {
        return false;
    }
    if matches!(row.get("PREF_OWNER"), None | Some(DbValue::Null)) {
        return true;
    }
    if row_number(row, "PREF_OWNER") != user
        || row_number(row, "PREF_PUSH") != 1
        || row_number(row, column) != 1
    {
        return false;
    }
    match row.get("QUIET_HOURS_ENABLED").and_then(DbValue::as_i64) {
        Some(0) => true,
        Some(1) => {
            let prefs = NotificationPrefs {
                quiet_hours_enabled: true,
                quiet_start: row_text(row, "QUIET_START"),
                quiet_end: row_text(row, "QUIET_END"),
                timezone: row_text(row, "TIMEZONE"),
                ..NotificationPrefs::default_for(user as u64)
            };
            matches!(is_in_quiet_hours(now, &prefs), Ok(false))
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn community_channels_and_local_time() {
        let mut row = DbRow::from([
            ("PUSH_NOTIFICATION_ENABLED".into(), DbValue::I64(1)),
            ("PREF_OWNER".into(), DbValue::I64(42)),
            ("PREF_PUSH".into(), DbValue::I64(1)),
            ("QUIET_HOURS_ENABLED".into(), DbValue::I64(0)),
        ]);
        let now = "2026-07-01T12:30:00Z".parse::<DateTime<Utc>>().unwrap();
        for (kind, key) in [
            ("mention", "MENTIONS"),
            ("comment", "REPLIES"),
            ("reply", "REPLIES"),
            ("like", "LIKES"),
            ("follow", "FOLLOWS"),
            ("direct_message", "DIRECT_MESSAGES"),
            ("group_post", "GROUP_EVENTS"),
            ("group_comment", "GROUP_EVENTS"),
            ("group_invite", "GROUP_EVENTS"),
        ] {
            row.insert(key.into(), DbValue::I64(1));
            assert!(allows(&row, 42, kind, true, now));
            row.insert(key.into(), DbValue::I64(0));
            assert!(!allows(&row, 42, kind, true, now));
        }
        assert!(allows(&row, 42, "login_alert", false, now));
        assert!(!allows(&row, 42, "retweet", false, now));
        row.insert("QUIET_HOURS_ENABLED".into(), DbValue::I64(1));
        for (key, value) in [
            ("TIMEZONE", "America/New_York"),
            ("QUIET_START", "08:00"),
            ("QUIET_END", "09:00"),
        ] {
            row.insert(key.into(), DbValue::String(value.into()));
        }
        for (date, allowed) in [
            ("2026-01-01T12:30:00Z", true),
            ("2026-07-01T12:00:00Z", false),
            ("2026-07-01T12:30:00Z", false),
            ("2026-07-01T13:00:00Z", true),
        ] {
            assert_eq!(allows(&row, 42, "retweet", true, date.parse().unwrap()), allowed);
        }
        row.insert("TIMEZONE".into(), DbValue::String("Invalid/Zone".into()));
        assert!(!allows(&row, 42, "retweet", true, now));
        assert!(super::super::push_prefs::parse_hh_mm_minutes("+1:00").is_err());
    }
}
