// 审核建议反馈（评分）契约解析与 Oracle 只读辅助模块。
// 从 `ai-moderation-feedback.json` 懒加载合法评分白名单与建表检查/加锁/读写 SQL，
// 供 `conversation_http` 与 `conversation_store` 校验审核员提交的反馈请求并读取历史评分。

use super::conversation_store::Error;
use oracle::{sql_type::ToSql, Connection, ErrorKind};
use serde::Deserialize;
use std::sync::OnceLock;

/// 审核建议反馈相关的 SQL 语句集合（表存在性探测、消息加锁、消息校验、评分读取与写入）。
#[derive(Deserialize)]
pub(super) struct Queries {
    pub schema: String,
    pub lock: String,
    pub message: String,
    pub read: String,
    pub save: String,
}

/// 审核建议反馈契约配置（合法评分选项与受控 SQL 映射）。
#[derive(Deserialize)]
struct Contract {
    ratings: Vec<String>,
    queries: Queries,
}

/// 懒加载内置 `ai-moderation-feedback.json` 契约单例。
fn contract() -> &'static Contract {
    static CONTRACT: OnceLock<Contract> = OnceLock::new();
    CONTRACT.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/ai-moderation-feedback.json"
        ))
        .expect("valid moderation feedback contract")
    })
}

/// 返回契约定义的审核反馈 SQL 集合。
pub(super) fn queries() -> &'static Queries {
    &contract().queries
}

/// 检查评分值是否命中契约定义的合法评分白名单。
pub(super) fn valid_rating(rating: &str) -> bool {
    contract().ratings.iter().any(|option| option == rating)
}

/// 严格解析审核反馈请求体：仅接受顶层 JSON 对象且只包含合法的 `rating` 字段。
pub(super) fn parse_rating(body: &[u8]) -> Option<String> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Request {
        rating: String,
    }
    if body.iter().copied().find(|byte| !byte.is_ascii_whitespace()) != Some(b'{') {
        return None;
    }
    let request: Request = serde_json::from_slice(body).ok()?;
    valid_rating(&request.rating).then_some(request.rating)
}

/// 执行返回单列文本的 Oracle 查询：未查到记录时返回 `Ok(None)`，其余错误统一映射为 `SchemaUnavailable`。
pub(super) fn optional_text(
    connection: &Connection,
    query: &str,
    values: &[(&str, &dyn ToSql)],
) -> Result<Option<String>, Error> {
    match connection.query_row_as_named::<String>(query, values) {
        Ok(value) => Ok(Some(value)),
        Err(error) if error.kind() == ErrorKind::NoDataFound => Ok(None),
        Err(_) => Err(Error::SchemaUnavailable),
    }
}

/// 探测审核反馈表在当前 Oracle Schema 中是否已就绪，用于向后兼容降级。
pub(super) fn table_present(connection: &Connection) -> Result<bool, Error> {
    Ok(optional_text(connection, &queries().schema, &[])?.is_some())
}

/// 按消息 ID 读取既有评分，并对落库值二次核验白名单以拦截异常或被污染的数据。
pub(super) fn read_rating(connection: &Connection, id: &str) -> Result<Option<String>, Error> {
    let rating = optional_text(connection, &queries().read, &[("message_id", &id)])?;
    if rating.as_deref().is_some_and(|value| !valid_rating(value)) {
        return Err(Error::SchemaUnavailable);
    }
    Ok(rating)
}
