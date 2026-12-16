//! Bounded S3 control replies. Only element content and the standard XML entities are needed.
// S3 分片控制面有界 XML 解析器：供 `storage::s3::multipart::xml` 解析上游返回的结构化控制响应
// （如 `InitiateMultipartUploadResult`、`CompleteMultipartUploadResult` 等）。
// 安全设计不变量：仅支持普通元素文本与标准 XML/数字字符实体，显式限制嵌套深度不超过 16 层，
// 拒绝 DTD、注释、外部实体与重复叶子字段，天然免疫 XXE 与实体扩展攻击。

use super::unavailable;
use std::io;

/// 解析后的极简 XML 元素节点（忽略标签属性，仅保留名称、反转义后的文本内容及子节点列表）。
pub(crate) struct Element {
    /// 元素标签名（仅允许 ASCII 字母数字与 `-`）。
    pub name: String,
    /// 元素内部经实体反转义后的文本内容。
    pub text: String,
    /// 有序子元素列表。
    pub children: Vec<Element>,
}
impl Element {
    /// 提取指定名称的唯一叶子子元素文本。
    /// 若目标子元素缺失、存在多个同名子元素或其内部还包含子节点，均判定响应结构异常并失败。
    pub fn field(&self, name: &str) -> io::Result<&str> {
        let mut found = self.children.iter().filter(|e| e.name == name);
        let e = found.next().ok_or_else(unavailable)?;
        if found.next().is_some() || !e.children.is_empty() {
            return Err(unavailable());
        }
        Ok(&e.text)
    }
}

/// 解码 XML 文本中的五种预定义命名实体及十进制/十六进制数字字符引用（`&#...;` / `&#x...;`）。
/// 遇到未闭合实体、未知自定义实体或非法 Unicode 标量值时立即报错。
fn unescape(mut s: &str) -> io::Result<String> {
    let mut out = String::new();
    while let Some((left, right)) = s.split_once('&') {
        out.push_str(left);
        let (entity, tail) = right.split_once(';').ok_or_else(unavailable)?;
        out.push(match entity {
            "amp" => '&',
            "quot" => '"',
            "lt" => '<',
            "gt" => '>',
            "apos" => '\'',
            _ => {
                // 仅额外支持标准数字字符引用，不展开外部/自定义实体以防止 XXE 与 Billion Laughs 攻击。
                let n = if let Some(hex) = entity.strip_prefix("#x") {
                    u32::from_str_radix(hex, 16).ok()
                } else {
                    entity.strip_prefix('#').and_then(|v| v.parse().ok())
                };
                n.and_then(char::from_u32).ok_or_else(unavailable)?
            }
        });
        s = tail;
    }
    out.push_str(s);
    Ok(out)
}

/// 将 UTF-8 字节切片解析为以 `root` 为根元素的 `Element` 树。
/// 采用迭代栈避免递归爆栈，严格限制最大深度为 16，并校验根节点闭合后不存在多余尾随内容。
pub(crate) fn parse(data: &[u8], root: &str) -> io::Result<Element> {
    let mut s = std::str::from_utf8(data).map_err(|_| unavailable())?.trim();
    // 若存在标准 XML 声明头（`<?xml ...?>`），先跳过声明部分再进入标签解析。
    if s.starts_with("<?xml ") {
        s = s.split_once("?>").ok_or_else(unavailable)?.1.trim_start();
    }
    let mut stack = Vec::<Element>::new();
    while !s.is_empty() {
        if !s.starts_with('<') {
            return Err(unavailable());
        }
        let (tag, rest) = s[1..].split_once('>').ok_or_else(unavailable)?;
        if let Some(close) = tag.strip_prefix('/') {
            // 闭合标签：必须与当前栈顶元素名称完全匹配。
            let node = stack.pop().ok_or_else(unavailable)?;
            if close != node.name {
                return Err(unavailable());
            }
            if let Some(parent) = stack.last_mut() {
                parent.children.push(node)
            } else {
                // 栈空表示根元素已闭合，必须匹配预期根名且后续仅允许空白字符。
                return if node.name == root && rest.trim().is_empty() {
                    Ok(node)
                } else {
                    Err(unavailable())
                };
            }
        } else {
            // 开始标签或自闭合标签：忽略首空白后的属性段（如 `xmlns="..."`），并限制标签名字符集与最大深度 16。
            let tag = tag.trim();
            let empty = tag.ends_with('/');
            let name = tag
                .trim_end_matches('/')
                .split_ascii_whitespace()
                .next()
                .ok_or_else(unavailable)?;
            if name.is_empty()
                || !name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
                || stack.len() >= 16
            {
                return Err(unavailable());
            }
            let node = Element {
                name: name.into(),
                text: String::new(),
                children: Vec::new(),
            };
            if empty {
                // 自闭合元素必须挂在已有父节点下（不允许空文档直接为自闭合根）。
                stack
                    .last_mut()
                    .ok_or_else(unavailable)?
                    .children
                    .push(node)
            } else {
                stack.push(node)
            }
        }
        // 读取当前标签到下一个 `<` 之间的文本内容，反转义后追加到当前活跃元素。
        let end = rest.find('<').ok_or_else(unavailable)?;
        if let Some(last) = stack.last_mut() {
            last.text.push_str(&unescape(&rest[..end])?);
        }
        s = &rest[end..];
    }
    // 输入耗尽仍未闭合根元素时判定为截断/畸形 XML。
    Err(unavailable())
}
