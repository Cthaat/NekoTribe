//! Bounded S3 control replies. Only element content and the standard XML entities are needed.
use super::unavailable;
use std::io;
pub(crate) struct Element {
    pub name: String,
    pub text: String,
    pub children: Vec<Element>,
}
impl Element {
    pub fn field(&self, name: &str) -> io::Result<&str> {
        let mut found = self.children.iter().filter(|e| e.name == name);
        let e = found.next().ok_or_else(unavailable)?;
        if found.next().is_some() || !e.children.is_empty() {
            return Err(unavailable());
        }
        Ok(&e.text)
    }
}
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
pub(crate) fn parse(data: &[u8], root: &str) -> io::Result<Element> {
    let mut s = std::str::from_utf8(data).map_err(|_| unavailable())?.trim();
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
            let node = stack.pop().ok_or_else(unavailable)?;
            if close != node.name {
                return Err(unavailable());
            }
            if let Some(parent) = stack.last_mut() {
                parent.children.push(node)
            } else {
                return if node.name == root && rest.trim().is_empty() {
                    Ok(node)
                } else {
                    Err(unavailable())
                };
            }
        } else {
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
                stack
                    .last_mut()
                    .ok_or_else(unavailable)?
                    .children
                    .push(node)
            } else {
                stack.push(node)
            }
        }
        let end = rest.find('<').ok_or_else(unavailable)?;
        if let Some(last) = stack.last_mut() {
            last.text.push_str(&unescape(&rest[..end])?);
        }
        s = &rest[end..];
    }
    Err(unavailable())
}
