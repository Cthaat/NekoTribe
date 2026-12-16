// 知识检索请求体解析与严格校验模块。
// 负责解析知识问答接口提交的可选 JSON 请求体（最大 4096 字节），提取搜索短语、技能标识与期望对话序号；
// 空请求体回退为默认值以兼容旧调用方，同时通过轻量字节扫描拦截重复 JSON 键并供审核建议等上游模块复用。

/// 请求体结构非法、超长、包含未知/重复键或字段值越界时返回的错误标记。
#[derive(Debug, PartialEq, Eq)]
pub struct InvalidBody;

/// 解析并通过校验的知识检索请求体参数。
#[derive(Debug, Default, PartialEq, Eq)]
pub struct KnowledgeSearchBody {
    /// 可选的独立检索短语（为空时由上游回退使用用户提问本身）。
    pub phrase: Option<String>,
    /// 可选的显式技能标识，目前仅允许 `"knowledge-answer"`。
    pub skill_id: Option<&'static str>,
    /// 可选的乐观并发控制序号，用于防止并发写入导致对话顺序错乱。
    pub expected_sequence: Option<i64>,
}

/// 将 JSON 数值校验为 `[1, 9_999_999_999]` 范围内的无小数正整数序号。
pub(super) fn expected_sequence(value: &serde_json::Value) -> Option<i64> {
    value
        .as_f64()
        .filter(|number| (1.0..=9_999_999_999.0).contains(number) && number.fract() == 0.0)
        .map(|number| number as i64)
}

/// 扫描原始 JSON 字节流，统计顶层对象中成员（`:`）数量是否超过 `max`。
/// 由于 `serde_json::Map` 会静默覆盖重复键，将本函数与反序列化后的 `map.len()` 联用可可靠拦截重复键注入。
pub(super) fn has_too_many_members(bytes: &[u8], max: usize) -> bool {
    let (mut depth, mut fields) = (0_i32, 0);
    let (mut in_string, mut escaped) = (false, false);
    // 按字节维护字符串字面量与嵌套深度状态机，仅在顶层对象（depth == 1）计数键值分隔符。
    for &c in bytes {
        if in_string {
            if escaped {
                escaped = false;
            } else if c == b'\\' {
                escaped = true;
            } else if c == b'"' {
                in_string = false;
            }
        } else if c == b'"' {
            in_string = true;
        } else if c == b'{' || c == b'[' {
            depth += 1;
        } else if c == b'}' || c == b']' {
            depth -= 1;
        } else if c == b':' && depth == 1 {
            fields += 1;
            if fields > max {
                return true;
            }
        }
    }
    false
}

/// Parses a bounded UTF-8 request body; an empty body or object uses the old behavior.
/// 解析并校验受限大小的 UTF-8 请求体；空请求体或空对象沿用历史默认行为。
pub fn parse(bytes: &[u8]) -> Result<KnowledgeSearchBody, InvalidBody> {
    if bytes.is_empty() {
        return Ok(KnowledgeSearchBody::default());
    }
    if bytes.len() > 4096 {
        return Err(InvalidBody);
    }
    let value: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| InvalidBody)?;
    let body = value.as_object().ok_or(InvalidBody)?;
    // 校验字段白名单，并通过原始顶层成员数对比拦截重复键。
    if body.keys().any(|key| {
        !matches!(
            key.as_str(),
            "search_phrase" | "skill_id" | "expected_sequence"
        )
    }) || has_too_many_members(bytes, body.len())
    {
        return Err(InvalidBody);
    }
    let skill_id = match body.get("skill_id") {
        None => None,
        Some(value) if value.as_str() == Some("knowledge-answer") => Some("knowledge-answer"),
        _ => return Err(InvalidBody),
    };
    // 对搜索短语执行与前端一致的 JS 空白裁剪，并限制字节长度上限及禁用 ASCII 控制字符。
    let phrase = if let Some(value) = body.get("search_phrase") {
        let trimmed = crate::auth::login::js_trim(value.as_str().ok_or(InvalidBody)?);
        if trimmed.is_empty()
            || trimmed.len() > 256
            || trimmed.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
        {
            return Err(InvalidBody);
        }
        Some(trimmed.to_owned())
    } else {
        None
    };
    let sequence = body
        .get("expected_sequence")
        .map(|value| expected_sequence(value).ok_or(InvalidBody))
        .transpose()?;
    Ok(KnowledgeSearchBody {
        phrase,
        skill_id,
        expected_sequence: sequence,
    })
}
