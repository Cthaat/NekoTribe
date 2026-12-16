//! Internal, versioned public terms data; callers supply authentication and deployment consistency.
// 公开服务条款数据源模块：负责解析并校验内置的中英文服务条款目录 JSON，
// 为每条文档生成基于内容长度前缀编码的 SHA-256 版本指纹，并提供受控的子串检索（discover）
// 与按 ID + 版本指纹精确还原（hydrate）能力。调用方需自行保证认证与部署一致性。
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashSet;

/// 条款目录解析、检索及引用还原过程中返回的受控错误类型。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    /// 目录元信息、文档数量、章节结构或文本字段不符合固定契约。
    InvalidCatalog,
    /// 检索关键词为空、超长、含控制字符或 limit 超出允许区间。
    InvalidQuery,
    /// 引用列表超长、字段格式非法或包含重复文档 ID。
    InvalidReference,
}

/// 指向单条公开服务条款文档的不可变引用，调用方需同时提供 ID 与 64 位 SHA-256 版本哈希。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reference {
    pub kind: String,
    pub id: i64,
    pub version: String,
}

/// 已解析并附带内容版本指纹的单条服务条款文档，供检索和上下文注入使用。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Source {
    pub kind: String,
    pub id: i64,
    pub version: String,
    pub key: String,
    pub locale: String,
    pub href: String,
    pub title: String,
    pub blocks: Vec<String>,
}

/// 校验目录中的字符串字段：必须存在、按 JS 规则去除空白后非空且字节长度不超过 64 KiB。
fn text(value: Option<&Value>) -> Result<&str, Error> {
    value
        .and_then(Value::as_str)
        .filter(|s| !crate::auth::login::js_trim(s).is_empty() && s.len() <= 65536)
        .ok_or(Error::InvalidCatalog)
}
/// 对条款元数据和全部正文段落计算确定性 SHA-256 版本哈希，采用长度前缀编码避免字段拼接歧义。
fn version(id: i64, key: &str, locale: &str, href: &str, title: &str, blocks: &[String]) -> String {
    let mut hash = Sha256::new();
    // 固定域分隔标签，隔离其他哈希用途
    hash.update(b"neko-ai-terms-v1\0");
    let values = [
        id.to_string(),
        key.into(),
        locale.into(),
        href.into(),
        title.into(),
        blocks.len().to_string(),
    ];
    for field in values.iter().chain(blocks.iter()) {
        hash.update(format!("{}:", field.len()).as_bytes());
        hash.update(field.as_bytes());
    }
    hex::encode(hash.finalize())
}

/// 严格解析公开条款目录 JSON，按固定语言与章节矩阵校验完整性并生成稳定 ID（1..=8）与版本指纹。
pub fn parse(input: &Value) -> Result<Vec<Source>, Error> {
    // 校验目录头部的固定标识、修订号与来源契约，防止加载错配文件
    if input["id"] != "AI-PUBLIC-TERMS-CATALOG"
        || input["revision"] != 1
        || input["source"] != "i18n/locales/{locale}.json#auth.terms.sections"
    {
        return Err(Error::InvalidCatalog);
    }
    // 中英双语 × 4 个固定章节，总数必须严格为 8 篇
    let documents = input["documents"]
        .as_array()
        .filter(|v| v.len() == 8)
        .ok_or(Error::InvalidCatalog)?;
    let mut result = Vec::new();
    for (li, locale) in ["zh", "en"].iter().enumerate() {
        for (index, section) in ["acceptance", "accounts", "conduct", "termination"]
            .iter()
            .enumerate()
        {
            let key = format!("terms.{section}");
            let href = format!("/{locale}/auth/terms#{section}");
            let matches: Vec<_> = documents
                .iter()
                .filter(|d| d["key"] == key && d["locale"] == *locale)
                .collect();
            // 每个 (locale, section) 组合必须唯一存在且跳转路径与规范一致
            if matches.len() != 1 || matches[0]["href"] != href {
                return Err(Error::InvalidCatalog);
            }
            let doc = matches[0];
            let title = text(doc.get("title"))?.to_owned();
            // conduct（行为规范）固定包含 5 个条款段落，其余章节均为单段
            let expected = if *section == "conduct" { 5 } else { 1 };
            let blocks = doc
                .get("blocks")
                .and_then(Value::as_array)
                .filter(|b| b.len() == expected)
                .ok_or(Error::InvalidCatalog)?
                .iter()
                .map(|b| text(Some(b)).map(str::to_owned))
                .collect::<Result<Vec<_>, _>>()?;
            // 按语言与章节顺序派生确定性主键 ID，保证跨部署引用稳定
            let id = (li * 4 + index + 1) as i64;
            let version = version(id, &key, locale, &href, &title, &blocks);
            result.push(Source {
                kind: "terms".into(),
                id,
                version,
                key,
                locale: (*locale).into(),
                href,
                title,
                blocks,
            });
        }
    }
    Ok(result)
}

/// 在已解析的条款目录中按关键词执行子串匹配，最多返回 `limit`（1..=20）条命中文档。
pub fn discover(catalog: &[Source], query: &str, limit: usize) -> Result<Vec<Source>, Error> {
    let term = crate::auth::login::js_trim(query);
    // 拒绝空白查询、超长输入、越界 limit 以及任意 ASCII 控制字符
    if term.is_empty()
        || term.len() > 256
        || !(1..=20).contains(&limit)
        || term.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
    {
        return Err(Error::InvalidQuery);
    }
    Ok(catalog
        .iter()
        .filter(|row| {
            row.title.contains(term) || row.blocks.iter().any(|block| block.contains(term))
        })
        .take(limit)
        .cloned()
        .collect())
}

/// 根据引用列表从目录中还原对应的条款全文；仅当 ID 与版本哈希同时精确匹配时才返回。
pub fn hydrate(catalog: &[Source], refs: &[Reference]) -> Result<Vec<Source>, Error> {
    if refs.len() > 20 {
        return Err(Error::InvalidReference);
    }
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for reference in refs {
        // 严格校验引用类型、安全整数 ID 范围、64 位小写 hex 哈希格式并拒绝重复 ID
        if reference.kind != "terms"
            || !(1..=999_999_999_999_999).contains(&reference.id)
            || reference.version.len() != 64
            || !reference
                .version
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            || !seen.insert(reference.id)
        {
            return Err(Error::InvalidReference);
        }
        // 版本不一致或不存在的引用静默跳过，防止返回已被替换的过期内容
        if let Some(row) = catalog
            .iter()
            .find(|row| row.id == reference.id && row.version == reference.version)
        {
            result.push(row.clone())
        }
    }
    Ok(result)
}
