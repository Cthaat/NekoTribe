// HTTP 请求参数敏感信息识别与脱敏模块。
// 在日志记录（`middleware::logging`）或审计输出前拦截包含令牌、密码、密钥、OAuth code 等字段的查询值，
// 统一替换为 `[redacted]`，防止敏感凭据进入结构化日志或外部可观测性系统。

/// 脱敏后用于替换敏感参数原始值的固定占位字符串。
const REDACTED_VALUE: &str = "[redacted]";
/// 精确匹配的常见敏感参数名黑名单（全小写，涵盖认证凭据、加密盒与 OAuth 授权码）。
const SENSITIVE_KEYS: &[&str] = &[
    "access_token",
    "refresh_token",
    "token",
    "password",
    "new_password",
    "confirm_password",
    "authorization",
    "cookie",
    "secret",
    "client_secret",
    "api_key",
    "secret_box",
    "code",
];

/// 判断指定参数键名是否属于敏感字段。
/// 先裁剪空白并转为 ASCII 小写，再同时匹配精确黑名单与 `_token` / `_secret` / `password` 模式规则。
pub fn is_sensitive_key(key: &str) -> bool {
    let normalized = key.trim().to_ascii_lowercase();
    // 精确黑名单覆盖常见别名，后缀/子串规则兜底自定义扩展字段（如 `csrf_token`、`old_password`）。
    SENSITIVE_KEYS.contains(&normalized.as_str())
        || normalized.ends_with("_token")
        || normalized.ends_with("_secret")
        || normalized.contains("password")
}

/// 遍历查询参数键值对序列，对所有命中 `is_sensitive_key` 的值替换为 `[redacted]`，
/// 非敏感键原样保留，返回脱敏后的键值对列表供日志格式化使用。
pub fn redact_query_pairs<'a>(
    pairs: impl IntoIterator<Item = (&'a str, &'a str)>,
) -> Vec<(String, String)> {
    pairs
        .into_iter()
        .map(|(key, value)| {
            let sanitized = if is_sensitive_key(key) {
                REDACTED_VALUE
            } else {
                value
            };
            (key.to_string(), sanitized.to_string())
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{is_sensitive_key, redact_query_pairs};

    #[test]
    fn redacts_token_password_and_secret_keys() {
        assert!(is_sensitive_key("password"));
        assert!(is_sensitive_key("refresh_token"));
        assert!(is_sensitive_key("client_secret"));
        assert!(is_sensitive_key("api_key"));
        assert!(is_sensitive_key("secret_box"));
        assert!(!is_sensitive_key("page"));

        let pairs = redact_query_pairs([("password", "123456"), ("page", "2")]);
        assert_eq!(
            pairs,
            vec![
                ("password".to_string(), "[redacted]".to_string()),
                ("page".to_string(), "2".to_string())
            ]
        );
    }
}
