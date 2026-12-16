// 首页信息流（Home Feed）SQL 契约加载模块。
// 编译期嵌入 `contracts/requirements/home-feed.json`，运行时按需反序列化并全局缓存，
// 为推荐排序与群组动态聚合查询提供与跨端契约一致的 SQL 片段。

use serde::Deserialize;
use std::sync::OnceLock;

/// 首页信息流各子查询对应的 SQL 模板集合（字段按 camelCase 映射契约 JSON）。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HomeFeedSql {
    /// 推荐内容时效性衰减计算 SQL 片段。
    pub(crate) recommendation_recency: String,
    /// 推荐综合排序分值计算 SQL 片段。
    pub(crate) recommendation_score: String,
    /// 群组活跃度聚合查询 SQL 片段。
    pub(crate) group_activity: String,
}

/// 获取全局缓存的首页信息流 SQL 契约；首次调用时解析内嵌 JSON，格式损坏视为构建契约错误直接 panic。
pub(crate) fn sql() -> &'static HomeFeedSql {
    static SQL: OnceLock<HomeFeedSql> = OnceLock::new();
    SQL.get_or_init(|| {
        serde_json::from_str(include_str!("../contracts/requirements/home-feed.json"))
            .expect("valid home feed SQL")
    })
}
