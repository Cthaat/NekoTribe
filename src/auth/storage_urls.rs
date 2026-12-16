//! Public URL mapping for the native login profile. No file I/O occurs here.
// 文件职责：纯内存实现受管存储资源 URL 规范化、存储键反解及删除引用解析策略，不执行任何文件 I/O。
// 核心流程：from_lookup() 加载并校验公开前缀、站点基址与 CDN 基址 -> normalize_avatar() 将头像路径规范为对外 URL -> managed_key() 与 delete_reference() 将相对路径或站内/退役域名 URL 反解为安全存储键。
// 上下游交互：挂载于 NativeState.storage_urls，服务于登录/注册头像渲染、媒体管理与删除清理；受管存储键路径安全检查依赖 crate::storage::local_policy::normalize_local_key。
// 关键不变量：若配置基址含嵌入凭据或非法 public_base（如 `//` 协议相对路径或纯斜杠），调用解析与规范化接口均 fail-closed 返回 Err(())；所有路径键严禁越界 `..` 遍历。
use reqwest::Url;

/// 公共媒体 URL 与本地存储键之间的双向映射策略。
#[derive(Clone, PartialEq, Eq)]
pub struct StorageUrlPolicy {
    public_base: String,
    base_url: String,
    cdn_base_url: String,
    invalid_credentials: bool,
    invalid_public_base: bool,
}

// 脱敏 Debug 实现，避免站点或 CDN 配置基址意外出现在诊断日志中。
impl std::fmt::Debug for StorageUrlPolicy {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("StorageUrlPolicy [redacted]")
    }
}

// 默认策略使用 `/storage` 公开前缀且不配置外部站点/CDN 域名。
impl Default for StorageUrlPolicy {
    fn default() -> Self {
        Self::from_lookup(|_| None)
    }
}

/// 与 ECMAScript `String.prototype.trim()` 对齐的去空白函数。
fn trim_js(value: &str) -> &str {
    value.trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{feff}')
}

// 存储 URL 解析、受管键提取与头像链接规范化实现。
impl StorageUrlPolicy {
    /// 返回已去除尾斜杠的站点根地址 `BASE_URL`。
    pub(crate) fn site_base_url(&self) -> &str {
        &self.base_url
    }

    /// 解析待删除媒体引用，返回 `(受管存储键, 可选的规范化外部 URL)`；非受管外站链接返回 `Ok((None, None))`，畸形或非法同源链接返回 `Err(())`。
    pub(crate) fn delete_reference(&self, input: &str) -> Result<(Option<String>, Option<String>), ()> {
        let input = trim_js(input);
        if input.is_empty() {
            return Ok((None, None));
        }
        // 剥离查询串与锚点，只对纯路径部分做受管键识别。
        let reference = input.split(['?', '#']).next().ok_or(())?;
        if reference.starts_with('/') {
            return self.managed_key(reference)?.map(|key| (Some(key), None)).ok_or(());
        }
        let url = Url::parse(reference).map_err(|_| ())?;
        if !matches!(url.scheme(), "http" | "https") || !url.username().is_empty() || url.password().is_some() {
            return Err(());
        }
        let path = url.path();
        let key = self.managed_key(path)?.or_else(|| {
            // 兼容已退役的自定义域名前缀，兜底提取 `/posts/` 或 `/avatars/` 发布命名空间后的相对键。
            // A retired custom base may still point into a publication namespace.
            let start = path.find("/posts/").into_iter().chain(path.find("/avatars/")).min()?;
            Some(path[start + 1..].to_owned())
        });
        if let Some(key) = key {
            return Ok((Some(key), Some(format!("{}{path}", url.origin().ascii_serialization()))));
        }
        // 属于当前站点或 CDN 同源却无法映射为受管存储键时显式报错，防止静默忽略异常站内引用。
        if [&self.base_url, &self.cdn_base_url].iter()
            .filter_map(|base| Url::parse(base).ok())
            .any(|base| base.origin() == url.origin())
        {
            return Err(());
        }
        Ok((None, None))
    }

    /// 尝试从相对路径或同源完整 URL 中剥离受管前缀（当前 `public_base` 及历史 `/storage/`、`/uploads/`、`/upload/`），并规范化为安全本地存储键。
    pub(crate) fn managed_key(&self, reference: &str) -> Result<Option<String>, ()> {
        if reference.is_empty() {
            return Ok(None);
        }
        if self.invalid_credentials || self.invalid_public_base {
            return Err(());
        }
        let prefixes = [
            format!("{}/", self.public_base),
            "/storage/".into(),
            "/uploads/".into(),
            "/upload/".into(),
        ];
        let find = |path: &str| -> Result<Option<String>, ()> {
            for prefix in &prefixes {
                if let Some(key) = path.strip_prefix(prefix) {
                    return crate::storage::local_policy::normalize_local_key(key)
                        .map(Some)
                        .map_err(|_| ());
                }
            }
            Ok(None)
        };
        if reference.starts_with('/') {
            return find(reference);
        }
        let base = if self.cdn_base_url.is_empty() {
            &self.base_url
        } else {
            &self.cdn_base_url
        };
        if base.is_empty() {
            return Ok(None);
        }
        // 仅当完整 URL 与当前生效基址严格同源时才视作受管资源。
        if let (Ok(url), Ok(origin)) = (Url::parse(reference), Url::parse(&format!("{base}/"))) {
            if url.origin() == origin.origin() {
                return find(url.path());
            }
        }
        Ok(None)
    }
    /// 从环境变量查询函数构建 `StorageUrlPolicy`，并提前标记非法 `STORAGE_PUBLIC_BASE` 或携带认证信息的基址。
    pub fn from_lookup(mut lookup: impl FnMut(&str) -> Option<String>) -> Self {
        let value = |s: Option<String>| trim_js(s.as_deref().unwrap_or_default()).to_owned();
        let raw = value(lookup("STORAGE_PUBLIC_BASE")).replace('\\', "/");
        // 拒绝纯斜杠或协议相对路径（`//...`），避免拼出指向任意外部主机的 URL。
        let invalid_public_base =
            (!raw.is_empty() && raw.trim_matches('/').is_empty()) || raw.starts_with("//");
        let raw = raw.trim_end_matches('/');
        let public_base = if raw.is_empty() {
            "/storage".to_owned()
        } else if raw.starts_with('/') {
            raw.to_owned()
        } else {
            format!("/{raw}")
        };
        let base_url = value(lookup("BASE_URL")).trim_end_matches('/').to_owned();
        let cdn_base_url = value(lookup("STORAGE_CDN_BASE_URL"))
            .trim_end_matches('/')
            .to_owned();
        // 禁止在公开基址 URL 中嵌入 userinfo 凭据，防止响应链接泄露密钥。
        let invalid_credentials = [&base_url, &cdn_base_url].iter().any(|value| {
            Url::parse(value).ok().is_some_and(|url| {
                !url.username().is_empty()
                    || url.password().is_some_and(|password| !password.is_empty())
            })
        });
        Self {
            public_base,
            base_url,
            cdn_base_url,
            invalid_credentials,
            invalid_public_base,
        }
    }

    /// 规范化用户头像地址：空值/默认头像、受管相对路径及同源受管 URL 重写为当前公开/CDN 地址，第三方外链原样保留。
    pub fn normalize_avatar(&self, input: &str) -> Result<String, ()> {
        if self.invalid_credentials || self.invalid_public_base {
            return Err(());
        }
        let value = trim_js(input);
        let base = if self.cdn_base_url.is_empty() {
            &self.base_url
        } else {
            &self.cdn_base_url
        };
        let build = |key: &str| -> Result<String, ()> {
            let key = normalize_key(key)?;
            let relative = format!("{}/{key}", self.public_base);
            if base.is_empty() {
                return Ok(relative);
            }
            let base = Url::parse(&format!("{base}/")).map_err(|_| ())?;
            Ok(base.join(&relative).map_err(|_| ())?.to_string())
        };
        if value.is_empty() || value == "/default-avatar.png" || value == "default-avatar.png" {
            return build("default-avatar.png");
        }
        let prefixes = [
            format!("{}/", self.public_base),
            "/storage/".to_owned(),
            "/uploads/".to_owned(),
            "/upload/".to_owned(),
        ];
        for prefix in &prefixes {
            if let Some(key) = value.strip_prefix(prefix) {
                return build(key);
            }
        }
        if base.is_empty() {
            return Ok(value.to_owned());
        }
        if let (Ok(url), Ok(origin)) = (Url::parse(value), Url::parse(&format!("{base}/"))) {
            if url.origin() == origin.origin() {
                for prefix in &prefixes {
                    if let Some(key) = url.path().strip_prefix(prefix) {
                        return build(key);
                    }
                }
            }
        }
        Ok(value.to_owned())
    }
}

/// 规范化受管相对路径键：统一斜杠方向、折叠 `.` 与空段、拦截越界 `..` 路径穿越并拒绝空路径。
fn normalize_key(value: &str) -> Result<String, ()> {
    let input = value.replace('\\', "/");
    let input = input.trim_start_matches('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in input.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if parts.pop().is_none() {
                    return Err(());
                }
            }
            _ => parts.push(part),
        }
    }
    if parts.is_empty() {
        return Err(());
    }
    let mut result = parts.join("/");
    if input.ends_with('/') {
        result.push('/');
    }
    Ok(result)
}
