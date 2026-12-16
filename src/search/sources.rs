// 全局搜索多数据源检索引擎（Oracle 只读快照）。
// 统一封装帖子、用户、群组、标签四类实体的可见性/拉黑/静音过滤、SQL 粗筛与 Rust 端精确 NFC 匹配，
// 并对外提供跨源聚合分页 (`search`)、前缀自动补全 (`suggest`) 与热搜事件权限复核 (`recheck`)。

use super::protocol::{highlights, nfc, TYPES};
use crate::db::oracle::DbError;
use oracle::Connection;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

/// 公共 CTE：筛选活跃用户，并排除与当前访问者存在双向拉黑或未过期单向静音关系的用户。
/// 当 `:viewer` 为 `NULL`（匿名访问）时，拉黑与静音条件自动不生效。
const USERS:&str="WITH eligible AS (
 SELECT u.user_id FROM n_users u WHERE u.is_active=1 AND u.status='active'
 AND NOT EXISTS (SELECT 1 FROM n_user_blocks b WHERE
 (b.user_id=:viewer AND b.target_user_id=u.user_id) OR (b.user_id=u.user_id AND b.target_user_id=:viewer))
 AND NOT EXISTS (SELECT 1 FROM n_user_mutes m WHERE m.user_id=:viewer AND m.target_user_id=u.user_id
 AND (m.expires_at IS NULL OR m.expires_at>CURRENT_TIMESTAMP)))";
/// 公共 CTE：筛选作者在 `eligible` 内、未删除且当前访问者通过 `fn_can_view_post` 权限校验的帖子，
/// 同时计算匿名公开标记 `public_hit`（用于约束热搜仅统计真正公开可见的内容）。
const POSTS:&str=", visible_posts AS (SELECT p.post_id,p.content,
 CASE WHEN p.visibility='public' AND fn_can_view_post(NULL,p.post_id)=1 THEN 1 ELSE 0 END AS public_hit
 FROM n_posts p JOIN eligible e ON e.user_id=p.author_id
 WHERE p.is_deleted=0 AND fn_can_view_post(:viewer,p.post_id)=1)";

/// 单条数据源扫描候选记录，已完成 NFC 规范化与精确子串校验。
struct Label {
    /// 实体唯一标识（帖子/用户/群组为数字字符串，标签为去除前导 `#` 并 NFC 后的名称）。
    id: String,
    /// 经 NFC 规范化后的命中展示文本。
    text: String,
    /// 该候选是否具备匿名公开可见性（决定是否可作为公共热搜的有效溯源）。
    public: bool,
    /// 同实体多字段命中时的优先序（数值越小越优先，例如用户 `username=0` 优于 `display_name=1`）。
    preference: u8,
}

// Only static SQL fragments are interpolated. The ASCII prefilter binds an escaped LIKE
// pattern; long and non-ASCII labels receive the exact full-text NFC check in Rust.
/// 扫描指定分类 `kind`（0=posts, 1=users, 2=groups, 3=tags）的可见候选记录并回调 `visit`。
/// SQL 层仅注入静态片段执行 ASCII 粗过滤，超长 CLOB 与非 ASCII 文本均放行至 Rust 端做精确 NFC 包含检查。
fn scan(
    c: &Connection,
    viewer: Option<i64>,
    kind: usize,
    term: &str,
    ids: Option<&str>,
    mut visit: impl FnMut(Label),
) -> Result<(), DbError> {
    // 按实体类别选择对应的可见性 CTE、候选投影 SQL 以及用于粗筛的字段表达式。
    let (cte,select,field)=match kind {
        0=>(POSTS,"SELECT TO_CHAR(p.post_id) id,p.content label,p.public_hit,0 pref FROM visible_posts p","DBMS_LOB.SUBSTR(label,500,1)"),
        1=>("","SELECT TO_CHAR(u.user_id) id,u.username label,1 public_hit,0 pref FROM v_user_profile_public u JOIN eligible e ON e.user_id=u.user_id UNION ALL
            SELECT TO_CHAR(u.user_id),u.display_name,1,1 FROM v_user_profile_public u JOIN eligible e ON e.user_id=u.user_id","label"),
        2=>("","SELECT TO_CHAR(g.group_id) id,g.name label,CASE WHEN g.privacy='public' THEN 1 ELSE 0 END public_hit,0 pref
            FROM n_groups g JOIN eligible e ON e.user_id=g.owner_id WHERE g.is_active=1 AND g.is_deleted=0 AND
            (g.privacy='public' OR EXISTS (SELECT 1 FROM n_group_members m WHERE m.group_id=g.group_id AND m.user_id=:viewer AND m.status='active'))","label"),
        3=>(POSTS,"SELECT t.name id,t.name label,MAX(p.public_hit) public_hit,0 pref FROM n_tags t
            JOIN n_post_tags pt ON pt.tag_id=t.tag_id JOIN visible_posts p ON p.post_id=pt.post_id GROUP BY t.name","label"),
        _=>return Err(DbError::SchemaNotReady)
    };
    // 帖子正文为 CLOB，SQL 仅检查前 500 字符；超过 500 字符的正文直接放行至 Rust 端全文匹配以防漏召回。
    let extra = if kind == 0 {
        "OR DBMS_LOB.GETLENGTH(label)>500"
    } else {
        ""
    };
    // 热搜复核场景按传入的 JSON ID 数组缩小扫描范围。
    let id_filter = if ids.is_some() {
        "AND id IN (SELECT value_id FROM JSON_TABLE(:ids, '$[*]' COLUMNS (value_id VARCHAR2(4000) PATH '$')))"
    } else {
        ""
    };
    // `ASCIISTR(field) <> field` 放行包含非 ASCII 字符的文本，由 Rust 执行统一的 Unicode NFC 比对；
    // `ORDER BY id` 使同实体多行（如用户的 username/display_name）相邻产出，便于下游流式去重。
    let sql = format!(
        r"{USERS}{cte}, labels AS ({select})
        SELECT id,label,public_hit,pref FROM labels WHERE label IS NOT NULL AND
        (TRANSLATE({field},'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz') LIKE :pattern ESCAPE '\'
        OR ASCIISTR({field})<>{field} {extra}) {id_filter} ORDER BY id"
    );
    // 转义 LIKE 通配符，防止用户输入 `%`/`_`/`\` 被解释为模式匹配符号。
    let escaped = term
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    let pattern = format!("%{escaped}%");
    let mut binds: Vec<(&str, &dyn oracle::sql_type::ToSql)> =
        vec![("viewer", &viewer), ("pattern", &pattern)];
    if ids.is_some() {
        binds.push(("ids", &ids));
    }
    for row in c.query_named(&sql, &binds)? {
        let row = row?;
        let raw: String = row.get(1)?;
        let text = nfc(&raw);
        // 标签 ID 统一剥离历史可能残留的前导 `#` 并执行 NFC 规范化。
        let id = if kind == 3 {
            nfc(row.get::<_, String>(0)?.trim_start_matches('#'))
        } else {
            row.get(0)?
        };
        // Rust 端精确校验：非空 ID 且 NFC 折叠文本确实包含目标关键词。
        if !id.is_empty() && text.to_ascii_lowercase().contains(term) {
            visit(Label {
                id,
                text,
                public: row.get::<_, i32>(2)? == 1,
                preference: row.get(3)?,
            });
        }
    }
    Ok(())
}

/// 实体排序 ID：数字主键按数值升序，标签名按 UTF-8 字典序升序。
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Id {
    Numeric(u64),
    Tag(String),
}

/// 全局搜索确定性全序位置键 `(分类序号, 匹配相关性等级, 实体 ID)`，同时作为游标分页锚点。
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Position(usize, u8, Id);
impl Position {
    /// 根据分类、匹配等级及字符串 ID 构造内部排序位置键。
    fn new(kind: usize, class: u8, id: &str) -> Result<Self, DbError> {
        let id = if kind == 3 {
            Id::Tag(id.to_owned())
        } else {
            Id::Numeric(id.parse().map_err(|_| DbError::SchemaNotReady)?)
        };
        Ok(Self(kind, class, id))
    }
    /// 序列化为游标载荷中的 `[kind_name, class, id_str]` 三元组。
    fn wire(&self) -> Value {
        let id = match &self.2 {
            Id::Numeric(n) => n.to_string(),
            Id::Tag(s) => s.clone(),
        };
        json!([TYPES[self.0], self.1, id])
    }
    /// 从已验签的游标三元组还原内部排序位置键。
    fn from_wire(value: &Value) -> Result<Self, DbError> {
        let kind = TYPES
            .iter()
            .position(|&t| value[0].as_str() == Some(t))
            .ok_or(DbError::SchemaNotReady)?;
        Self::new(
            kind,
            value[1].as_u64().ok_or(DbError::SchemaNotReady)? as u8,
            value[2].as_str().ok_or(DbError::SchemaNotReady)?,
        )
    }
}

/// 计算折叠后文本与查询词的匹配等级：0 = 精确相等，1 = 前缀匹配，2 = 任意子串包含。
fn class(label: &str, term: &str) -> u8 {
    if label == term {
        0
    } else if label.starts_with(term) {
        1
    } else {
        2
    }
}

/// 开启 Oracle 只读事务快照，保证单次请求内多表扫描看到同一一致的时间点视图。
fn snapshot(c: &Connection) -> Result<(), DbError> {
    c.execute("SET TRANSACTION READ ONLY", &[])?;
    Ok(())
}

/// 单页跨源聚合搜索结果。
pub struct Page {
    /// 包含 `counts`（各分类总命中数）与 `sections`（当前页按分类分组的条目列表）的响应体。
    pub data: Value,
    /// 当前页最后一条记录的游标锚点；仅当存在后续页时为 `Some`。
    pub last: Option<Value>,
    /// 全局排序最靠前的匿名公开命中 `(kind, id)`，供首页搜索记录热搜溯源。
    pub source: Option<(String, String)>,
}

/// 执行跨数据源聚合搜索与确定性游标分页。
/// 在只读快照内扫描目标分类，按 `Position` 维护有界 Top-(limit+1) 窗口，并输出各分类计数、高亮区间与热搜溯源。
pub fn search(
    c: &Connection,
    viewer: Option<i64>,
    term: &str,
    selected: &str,
    limit: usize,
    after: Option<&Value>,
) -> Result<Page, DbError> {
    snapshot(c)?;
    let after = after.map(Position::from_wire).transpose()?;
    let mut counts = BTreeMap::new();
    let mut sections = BTreeMap::new();
    let mut page = BTreeMap::new();
    let mut source: Option<Position> = None;
    for (kind, name) in TYPES.iter().copied().enumerate() {
        // 即使只查单个分类，仍预先填充所有分类的空数组与 0 计数以保持响应 schema 稳定。
        sections.insert(name, Vec::new());
        let mut count = 0;
        // 统一接收单个实体合并去重后的最优命中：更新总数、全局公开溯源及分页有界窗口。
        let mut accept =
            |id: String, (rank, _, label, public): (u8, u8, String, bool)| -> Result<(), DbError> {
                count += 1;
                let pos = Position::new(kind, rank, &id)?;
                // 热搜溯源跟踪全局最靠前的公开命中，不受当前页游标截断影响。
                if public && source.as_ref().is_none_or(|s| &pos < s) {
                    source = Some(pos.clone());
                }
                // 跳过已位于游标锚点之前或等于锚点的历史条目。
                if after.as_ref().is_some_and(|a| &pos <= a) {
                    return Ok(());
                }
                // 窗口已满 `limit + 1` 且新项排在当前最末项之后时直接剪枝。
                if page.len() > limit && page.last_key_value().is_some_and(|(k, _)| k <= &pos) {
                    return Ok(());
                }
                page.insert(pos, (id, label));
                if page.len() > limit + 1 {
                    page.pop_last();
                }
                Ok(())
            };
        if selected == "all" || selected == name {
            let mut pending: Option<(String, (u8, u8, String, bool))> = None;
            let mut tags = BTreeMap::new();
            let mut failure = Ok(());
            scan(c, viewer, kind, term, None, |label| {
                // 元组顺序 `(匹配等级, 字段偏好, 展示文本, 是否公开)` 直接用于择优比较。
                let hit = (
                    class(&label.text.to_ascii_lowercase(), term),
                    label.preference,
                    label.text,
                    label.public,
                );
                if kind == 3 {
                    // 标签原始拼写可能因 `#` 前缀或非 NFC 形式分散在多行，需按规范化后的 ID 归并，
                    // 取最优显示命中，同时对 `public` 做逻辑或（只要任一原拼写有公开帖子即视为公开）。
                    tags.entry(label.id)
                        .and_modify(|old: &mut (u8, u8, String, bool)| {
                            let public = old.3 || hit.3;
                            if hit < *old {
                                *old = hit.clone();
                            }
                            old.3 = public;
                        })
                        .or_insert(hit);
                    return;
                }
                // 非标签实体借助 SQL 的 `ORDER BY id` 按相邻行流式折叠（如用户同时命中 username 和 display_name）。
                if let Some((id, prior)) = pending.as_mut() {
                    if id == &label.id {
                        if hit < *prior {
                            *prior = hit;
                        }
                        return;
                    }
                }
                if let Some((id, prior)) = pending.replace((label.id, hit)) {
                    if failure.is_ok() {
                        failure = accept(id, prior);
                    }
                }
            })?;
            failure?;
            if let Some((id, prior)) = pending {
                accept(id, prior)?;
            }
            for (id, hit) in tags {
                accept(id, hit)?;
            }
        }
        counts.insert(name, count);
    }
    // 若保留了第 `limit + 1` 条探测项，弹出它并标记存在下一页以签发 `last` 锚点。
    let more = page.len() > limit;
    if more {
        page.pop_last();
    }
    let last = page
        .last_key_value()
        .filter(|_| more)
        .map(|(p, _)| p.wire());
    for (pos, (id, label)) in page {
        sections
            .get_mut(TYPES[pos.0])
            .expect("known section")
            .push(json!({"id":id,"label":label,"highlights":highlights(&label,term)}));
    }
    let source = source.map(|p| {
        let wire = p.wire();
        (TYPES[p.0].to_owned(), wire[2].as_str().unwrap().to_owned())
    });
    Ok(Page {
        data: json!({"counts":counts,"sections":sections}),
        last,
        source,
    })
}

/// 跨全部四类数据源执行前缀自动补全建议：按小写折叠文本去重并维护字典序前 `limit` 条结果。
pub fn suggest(
    c: &Connection,
    viewer: Option<i64>,
    term: &str,
    limit: usize,
) -> Result<Value, DbError> {
    snapshot(c)?;
    let mut labels = BTreeMap::<String, String>::new();
    for kind in 0..TYPES.len() {
        scan(c, viewer, kind, term, None, |r| {
            let key = r.text.to_ascii_lowercase();
            // 仅保留前缀命中项；相同折叠键保留字典序更小的展示文本，并即时截断超额尾部。
            if key.starts_with(term) {
                labels
                    .entry(key)
                    .and_modify(|s| {
                        if r.text.as_str() < s.as_str() {
                            *s = r.text.clone();
                        }
                    })
                    .or_insert(r.text);
                if labels.len() > limit {
                    labels.pop_last();
                }
            }
        })?;
    }
    Ok(Value::Array(
        labels
            .into_values()
            .map(|text| json!({"text":text,"highlights":highlights(&text,term)}))
            .collect(),
    ))
}

// Group all events referencing the same source before rechecking its current labels.
/// 按溯源实体 `(实体分类, 实体ID)` 归并后的热搜事件计数表（`term -> 出现次数`）。
pub type Events = BTreeMap<(String, String), BTreeMap<String, u64>>;

/// 对 Redis 中读取的热搜事件执行实时回表权限与内容复核，输出前 `limit` 条有效热搜词。
/// 仅当溯源实体当前仍处于匿名公开且对当前访问者可见、且最新文本仍包含原词时才计入排名。
pub fn recheck(
    c: &Connection,
    viewer: Option<i64>,
    events: Events,
    limit: usize,
) -> Result<Value, DbError> {
    snapshot(c)?;
    let mut counts = BTreeMap::<String, u64>::new();
    for (kind, name) in TYPES.iter().copied().enumerate() {
        let ids: Vec<_> = events
            .keys()
            .filter(|(t, _)| t == name)
            .map(|(_, id)| id)
            .collect();
        // 记录已计数的 `(实体ID, 搜索词)`，防止同实体多字段命中（如用户的 username 与 display_name）重复累加。
        let mut seen = BTreeSet::new();
        // 分批（每批 32 个 ID）回表扫描，控制 `JSON_TABLE` 绑定参数体积与单次查询开销。
        for batch in ids.chunks(32) {
            let selected = json!(batch).to_string();
            // 标签 ID 经 NFC 规范化且剥离了 `#`，与源表原始拼写可能不同，因此跳过 SQL ID 过滤做单次可见标签扫描。
            // Tag IDs are NFC; legacy spellings may differ in the source table.
            let selected = (kind != 3).then_some(selected.as_str());
            scan(c, viewer, kind, "", selected, |r| {
                // 已转为非公开的内容不再贡献热搜热度，防止私密内容经热搜泄露。
                if !r.public {
                    return;
                }
                if let Some(terms) = events.get(&(name.to_owned(), r.id.clone())) {
                    let label = r.text.to_ascii_lowercase();
                    for (term, n) in terms {
                        if label.contains(term) && seen.insert((r.id.clone(), term.clone())) {
                            *counts.entry(term.clone()).or_default() += n;
                        }
                    }
                }
            })?;
            // 标签分支未按 batch 过滤，首次扫描即已覆盖全部可见标签，无需重复执行后续批次。
            if kind == 3 {
                break;
            }
        }
    }
    // 按复核后的有效热度降序排名，同热度按词条字典序升序确保结果稳定。
    let mut ranked: Vec<_> = counts.into_iter().collect();
    ranked.sort_unstable_by(|(a, n), (b, m)| m.cmp(n).then_with(|| a.cmp(b)));
    Ok(Value::Array(
        ranked
            .into_iter()
            .take(limit)
            .map(|(term, count)| json!({"term":term,"count":count}))
            .collect(),
    ))
}
