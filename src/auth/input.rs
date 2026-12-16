// 认证链路共享的输入校验函数：涵盖新邮箱格式、注册名称与新密码长度检查。
// 上游供 OTP 发送、注册与密码重置等接口调用；
// 关键不变量：长度边界采用 UTF-16 码元计数，与原有 Nuxt/JavaScript `String.length` 保持严格一致。

use crate::httpx::errors::ApiError;
use std::sync::OnceLock;

/// 校验新邮箱地址格式（用于注册、换绑邮箱等场景），额外拒绝前导点与连续点号。
pub(crate) fn require_new_email(value: &str) -> Result<(), ApiError> {
    static PATTERN: OnceLock<regex::Regex> = OnceLock::new();
    let pattern = PATTERN.get_or_init(|| {
        regex::Regex::new(
            r"^[A-Za-z0-9_'+\-.]*[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$",
        )
        .expect("fixed email pattern")
    });
    // 正则允许本地部出现点号，这里额外阻断前导 '.' 与连续 '..' 的非法格式。
    if value.starts_with('.') || value.contains("..") || !pattern.is_match(value) {
        return Err(ApiError::bad_request("邮箱格式错误"));
    }
    Ok(())
}

/// 校验注册用户名或昵称至少包含 2 个 UTF-16 码元（兼容 JS 字符长度语义），不满足时返回指定文案。
pub(crate) fn require_registration_name(value: &str, message: &str) -> Result<(), ApiError> {
    if value.encode_utf16().count() < 2 {
        return Err(ApiError::bad_request(message));
    }
    Ok(())
}

// Existing Nuxt new-password length semantics; login keeps legacy short passwords.
/// 校验新设密码至少包含 6 个 UTF-16 码元；仅约束注册/改密，登录流程保留对历史短密码的兼容。
pub(crate) fn require_new_password(password: &str) -> Result<(), ApiError> {
    if password.encode_utf16().count() < 6 {
        return Err(ApiError::bad_request("密码至少需要6个字符"));
    }
    Ok(())
}
