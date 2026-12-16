//! Controlled internal skill selection; callers supply real current authorization.
// 受控内部 AI 技能选择与注册表模块：维护已发布技能的静态目录及工具白名单，
// 将数据库中的启用列表构造成 `Registry`，对外暴露用途级可用性视图，并在单次请求中结合作用域校验
// 与调用方提供的实时鉴权回调产出一次性的 `Selection` 快照。
use std::collections::HashSet;

/// 技能注册或选择失败时的统一错误（对外不区分未启用、非法入参与鉴权拒绝）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    Unavailable,
}

/// 单次技能选择的作用域上下文，群组场景（`purpose == "group"`）必须携带合法 `group_id`。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Scope {
    pub actor_id: i64,
    pub purpose: String,
    pub group_id: Option<i64>,
}

/// 单次校验与实时鉴权通过后返回的技能选择快照，仅对当次执行有效。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Selection {
    pub scope: Scope,
    pub id: String,
    pub version: u32,
    pub selection: String,
    pub tools: Vec<String>,
}

/// 已通过白名单与去重校验的启用技能注册表。
pub struct Registry {
    enabled: HashSet<String>,
}

/// 按四大业务用途汇总的用户侧技能可用性布尔视图。
#[derive(serde::Serialize)]
pub struct UserAvailability {
    pub knowledge: bool,
    pub writing: bool,
    pub group: bool,
    pub moderation: bool,
}

/// 当前已发布技能定义契约版本号。
const SKILL_VERSION: u32 = 1;

/// 暴露给可用性查询接口的单条技能元信息。
#[derive(serde::Serialize)]
pub(crate) struct SkillAvailability {
    pub(crate) id: &'static str,
    pub(crate) purpose: &'static str,
    pub(crate) version: u32,
    pub(crate) enabled: bool,
    explicit_selection: bool,
}

impl UserAvailability {
    /// 将用途级布尔开关展开为包含技能 ID、版本与显式选择标志的固定数组。
    pub(crate) fn skills(&self) -> [SkillAvailability; 4] {
        [
            ("knowledge", self.knowledge),
            ("writing", self.writing),
            ("group", self.group),
            ("moderation", self.moderation),
        ]
        .map(|(purpose, enabled)| {
            let (id, _) = definition(purpose).expect("released skill purpose");
            SkillAvailability {
                id,
                purpose,
                version: SKILL_VERSION,
                enabled,
                explicit_selection: true,
            }
        })
    }
}

/// 静态技能目录：将业务 `purpose` 映射到唯一技能 ID 及其允许调用的工具白名单。
fn definition(purpose: &str) -> Option<(&'static str, &'static [&'static str])> {
    match purpose {
        "knowledge" => Some(("knowledge-answer", &["public_search"])),
        "writing" => Some(("writing-draft", &[])),
        "group" => Some(("group-brief", &["public_search", "public_statistics"])),
        "moderation" => Some(("moderation-advice", &["public_search"])),
        _ => None,
    }
}
impl Registry {
    /// 返回按字典序排列的已启用技能 ID 列表，供状态查询和序列化输出。
    pub(crate) fn enabled_ids(&self) -> Vec<String> {
        let mut ids: Vec<_> = self.enabled.iter().cloned().collect();
        ids.sort_unstable();
        ids
    }

    /// 根据当前启用集合生成按业务用途划分的可用性摘要。
    pub fn user_availability(&self) -> UserAvailability {
        UserAvailability {
            knowledge: self.enabled.contains("knowledge-answer"),
            writing: self.enabled.contains("writing-draft"),
            group: self.enabled.contains("group-brief"),
            moderation: self.enabled.contains("moderation-advice"),
        }
    }

    /// 从技能 ID 切片构造注册表：严格拒绝任何未发布技能 ID 或重复项。
    pub fn new(enabled: &[String]) -> Result<Self, Error> {
        let mut selected = HashSet::new();
        for id in enabled {
            if !["knowledge", "writing", "group", "moderation"]
                .iter()
                .any(|p| definition(p).is_some_and(|(known, _)| known == id))
                || !selected.insert(id.clone())
            {
                return Err(Error::Unavailable);
            }
        }
        Ok(Self { enabled: selected })
    }
    /// 结合作用域约束、启用状态与实时鉴权回调为当前请求解析唯一技能及工具白名单。
    /// A successful selection is a snapshot, never a durable authorization grant.
    pub fn select(
        &self,
        scope: &Scope,
        skill_id: Option<&str>,
        authorize: impl FnOnce(&Scope) -> Result<(), Error>,
    ) -> Result<Selection, Error> {
        let (id, tools) = definition(&scope.purpose).ok_or(Error::Unavailable)?;
        // 统一校验：操作者 ID 合法、group_id 与 group 用途严格绑定、显式 skill_id 与用途一致且技能已启用
        if !(1..=9_007_199_254_740_991).contains(&scope.actor_id)
            || (scope.purpose == "group"
                && !scope
                    .group_id
                    .is_some_and(|id| (1..=999_999_999_999_999).contains(&id)))
            || (scope.purpose != "group" && scope.group_id.is_some())
            || skill_id.is_some_and(|selected| selected != id)
            || !self.enabled.contains(id)
        {
            return Err(Error::Unavailable);
        }
        // 在静态与配置校验全部通过后执行调用方的实时权限校验
        authorize(scope).map_err(|_| Error::Unavailable)?;
        Ok(Selection {
            scope: scope.clone(),
            id: id.into(),
            version: SKILL_VERSION,
            selection: if skill_id.is_some() {
                "explicit"
            } else {
                "purpose-default"
            }
            .into(),
            tools: tools.iter().map(|v| (*v).into()).collect(),
        })
    }
}
