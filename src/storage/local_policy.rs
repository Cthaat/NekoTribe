// 存储安全与范围读取策略模块：提供对象键规范化校验与单区间 HTTP `Range` 解析。
// 该模块由 `local_http`、`s3` 及 `media::private_read` 共享调用，确保本地磁盘与对象存储执行一致的安全边界：
// 1. 阻止路径穿越（`..`/`.`）、控制字符及 Windows 保留设备名绕过；
// 2. 强制单区间字节范围语义并校验边界，避免多区间放大攻击或越界读取。

use serde::Serialize;

/// 存储策略校验错误，对应 HTTP 层的 400（非法键）或 416（不可满足的字节范围）。
#[derive(Debug, PartialEq, Eq)]
pub enum StoragePolicyError {
    /// 对象键包含路径穿越段、非法字符、尾随点/空格或 Windows 保留设备名。
    InvalidKey,
    /// `Range` 请求头格式非法、为多区间、针对空文件，或起止偏移超出对象大小。
    InvalidRange,
}

/// 经文件大小裁剪并校验通过的闭区间字节范围 `[start, end]`。
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct ByteRange {
    /// 起始字节偏移（含，从 0 开始）。
    pub start: u64,
    /// 结束字节偏移（含，保证 `start <= end < size`）。
    pub end: u64,
}

/// 判断规范化后的对象键是否属于受控私密命名空间（私聊或私密帖子附件）。
/// 此类键禁止通过公开 `/storage` 路由直接访问，且写入 S3 时需附加 `private, no-store` 缓存策略。
pub(crate) fn is_private_storage_key(key: &str) -> bool {
    key.starts_with("private/chat/") || key.starts_with("private/post/")
}

/// 规范化并严格校验存储对象键，返回统一以 `/` 分隔的相对键路径。
/// 校验覆盖跨平台路径安全不变量，防止目录穿越、Windows 静默截断绕过及设备文件打开风险。
pub fn normalize_local_key(key: &str) -> Result<String, StoragePolicyError> {
    // 统一将反斜杠转为正斜杠，防止 Windows 风格路径分隔符绕过逐段校验。
    let normalized = key.replace('\\', "/");
    for part in normalized.split('/') {
        // 拒绝空段（含首尾斜杠或连续斜杠）、`.`/`..` 目录跳转、Windows 会自动剥离的尾随点/空格，
        // 以及 ASCII 控制字符和 Windows 文件名保留特殊字符。
        if part.is_empty()
            || part == "."
            || part == ".."
            || part.ends_with('.')
            || part.ends_with(' ')
            || part
                .chars()
                .any(|c| c < ' ' || c == '\u{7f}' || "<>:\"|?*".contains(c))
        {
            return Err(StoragePolicyError::InvalidKey);
        }
        // 提取首扩展名前的主文件名并忽略尾部空格，用于匹配 Windows 保留设备名（不区分大小写）。
        let base = part
            .split('.')
            .next()
            .unwrap_or_default()
            .trim_end_matches(' ')
            .to_ascii_uppercase();
        // 拦截标准 DOS/Windows 设备保留名以及 COM1-9/LPT1-9（含可能被系统映射的上标数字 ¹²³）。
        let device = matches!(
            base.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        ) || base
            .strip_prefix("COM")
            .or_else(|| base.strip_prefix("LPT"))
            .is_some_and(|n| {
                matches!(
                    n,
                    "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            });
        if device {
            return Err(StoragePolicyError::InvalidKey);
        }
    }
    Ok(normalized)
}

/// 解析 HTTP `Range` 请求头为单个闭区间 `ByteRange`；若请求头为空白则返回 `Ok(None)` 表示读取全文。
/// 刻意仅支持 RFC 9110 单一 `bytes=` 范围，任何逗号分隔的多区间均会因非数字校验返回 `InvalidRange`。
pub fn parse_local_byte_range(
    header: &str,
    size: u64,
) -> Result<Option<ByteRange>, StoragePolicyError> {
    // 使用与前端一致的 JS 空白裁剪规则并统一转为 ASCII 小写。
    let header = crate::auth::login::js_trim(header).to_ascii_lowercase();
    if header.is_empty() {
        return Ok(None);
    }
    let value = header
        .strip_prefix("bytes=")
        .ok_or(StoragePolicyError::InvalidRange)?;
    let (raw_start, raw_end) = value
        .split_once('-')
        .ok_or(StoragePolicyError::InvalidRange)?;
    // 空文件不存在任何有效字节区间；同时要求起止字段仅含 ASCII 数字，自然拒绝多区间（含 `,`）和负号。
    if size == 0
        || !raw_start
            .bytes()
            .chain(raw_end.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return Err(StoragePolicyError::InvalidRange);
    }
    let (start, end) = if raw_start.is_empty() {
        // 后缀字节范围（`bytes=-N`）：读取文件末尾最多 N 字节，若 N 为 0 或缺失则非法。
        if raw_end.is_empty() {
            return Err(StoragePolicyError::InvalidRange);
        }
        // 数值溢出时饱和到 `u64::MAX` 并裁剪至文件总长度，符合 RFC 对超大后缀的截断语义。
        let suffix = raw_end.parse::<u64>().unwrap_or(u64::MAX).min(size);
        if suffix == 0 {
            return Err(StoragePolicyError::InvalidRange);
        };
        (size - suffix, size - 1)
    } else {
        // 起始偏移范围（`bytes=start-` 或 `bytes=start-end`）：起始位置必须严格小于文件长度。
        let start = raw_start
            .parse::<u64>()
            .map_err(|_| StoragePolicyError::InvalidRange)?;
        if start >= size {
            return Err(StoragePolicyError::InvalidRange);
        }
        // 未指定结束偏移时读取至文件末尾；否则将结束偏移裁剪至 `size - 1`。
        let end = if raw_end.is_empty() {
            size - 1
        } else {
            raw_end.parse::<u64>().unwrap_or(u64::MAX).min(size - 1)
        };
        (start, end)
    };
    // 防止出现起止倒置（如 `bytes=10-5`）。
    if end < start {
        return Err(StoragePolicyError::InvalidRange);
    }
    Ok(Some(ByteRange { start, end }))
}
