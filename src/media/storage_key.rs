// 媒体对象存储键生成模块：仅使用服务端受控的归属用户、媒体分类、UTC 年月与随机 UUID 拼接路径。
// 上游：由 `src/media/upload.rs` 在校验媒体类型后调用 `new_key` 生成逻辑存储路径。
// 下游：经由 `storage::local_policy::normalize_local_key` 二次校验路径规范性，彻底隔离客户端文件名风险。

use chrono::{DateTime, Datelike, TimeZone, Utc};

/// Construct a storage key from server-controlled identity and time only.
/// 生成形如 `posts/<bucket>/<user>/<YYYY>/<MM>/<uuid_v4><ext>` 的规范化存储键。
/// 要求 `user` 落在 `1..=i64::MAX`、媒体类型属于受支持集合、扩展名为 `.` 加 1~16 位 ASCII 字母数字，并统一转换为 UTC 年月。
pub fn new_key<T: TimeZone>(
    user: u64,
    media_type: &str,
    extension: &str,
    now: DateTime<T>,
) -> Result<String, ()> {
    // 校验用户 ID 合法且可无损转为 Oracle 使用的有符号 64 位整数
    if user == 0 || user > i64::MAX as u64 {
        return Err(());
    }
    // 将细粒度媒体分类映射到存储顶层目录桶（GIF 与普通图片共享 images 目录）
    let bucket = match media_type {
        "image" | "gif" => "images",
        "video" => "videos",
        "audio" => "audio",
        "file" => "files",
        _ => return Err(()),
    };
    // 统一扩展名为小写并严格校验格式：必须以 '.' 开头且后续 1~16 字符全为小写字母或数字，防止路径穿越
    let extension = extension.to_ascii_lowercase();
    if !(2..=17).contains(&extension.len())
        || !extension.starts_with('.')
        || !extension[1..]
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    {
        return Err(());
    }
    // 统一按 UTC 划分年月目录，避免不同节点时区差异导致路径分片不一致
    let now = now.with_timezone(&Utc);
    let key = format!(
        "posts/{bucket}/{user}/{:04}/{:02}/{}{extension}",
        now.year(),
        now.month(),
        uuid::Uuid::new_v4()
    );
    // 复用本地存储策略做最终路径规范化与安全复核
    crate::storage::local_policy::normalize_local_key(&key).map_err(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    #[test]
    fn uses_utc_time_server_uuid_and_expected_buckets() {
        let time = chrono::FixedOffset::east_opt(8 * 3600)
            .unwrap()
            .with_ymd_and_hms(2026, 3, 1, 0, 30, 0)
            .unwrap();
        for (kind, bucket) in [
            ("image", "images"),
            ("gif", "images"),
            ("video", "videos"),
            ("audio", "audio"),
            ("file", "files"),
        ] {
            let key = new_key(42, kind, ".PNG", time).unwrap();
            let prefix = format!("posts/{bucket}/42/2026/02/");
            let name = key
                .strip_prefix(&prefix)
                .unwrap()
                .strip_suffix(".png")
                .unwrap();
            assert_eq!(uuid::Uuid::parse_str(name).unwrap().get_version_num(), 4);
        }
    }

    #[test]
    fn rejects_unsafe_keys_and_unsupported_kinds() {
        let now = chrono::Utc::now();
        for (user, kind, ext) in [
            (0, "file", ".txt"),
            (1, "other", ".txt"),
            (1, "file", "."),
            (1, "file", ".../x"),
            (1, "file", ".a b"),
            (1, "file", ".abcdefghijklmnopq"),
        ] {
            assert!(new_key(user, kind, ext, now).is_err());
        }
    }
}
