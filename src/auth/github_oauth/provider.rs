// 文件职责：封装 GitHub OAuth 外部提供商客户端，负责凭据加载校验、PKCE S256 授权地址构造及授权码换取用户身份。
// 核心流程：from_lookup 校验环境变量并构建加固 HTTP 客户端 -> authorization_url 生成带 PKCE 挑战的跳转地址 -> verify/verify_with 换取 access_token 并拉取 GitHub profile。
// 上下游交互：由 github_oauth::mod 作为 Axum Extension 注入并在发起与回调阶段调用；超时、响应体上限与上游端点来自契约 spec()。
// 关键不变量：对外请求强制 HTTPS、禁用重定向与代理，分块限制响应体大小，并校验 GitHub 用户 ID 在 JS 安全整数范围内。
use super::{spec, Identity, CALLBACK};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use reqwest::{header::ACCEPT, Client, Request};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{future::Future, time::Duration};
use url::Url;

/// 允许接受的 GitHub 用户 ID 上限（与 JS `Number.MAX_SAFE_INTEGER` 保持一致）。
const MAX_SAFE_ID: u64 = 9_007_199_254_740_991;
/// GitHub REST API 要求的固定 User-Agent 标识。
const USER_AGENT: &str = "NekoTribe-OAuth";

/// GitHub OAuth 上游调用引擎，内部封装复用连接池的 `reqwest::Client` 与应用凭据。
#[derive(Clone)]
pub struct GithubOAuth {
    client: Client,
    client_id: String,
    client_secret: String,
    redirect_uri: Url,
}

// GitHub OAuth 客户端构造、授权地址拼装与身份核验方法。
impl GithubOAuth {
    /// 从环境变量查询函数构建 `GithubOAuth` 实例；凭据缺失、回调地址不合规或客户端构建失败时返回 `None` 以安全关闭该能力。
    pub fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Option<Self> {
        let client_id = lookup("GITHUB_OAUTH_CLIENT_ID")?.trim().to_owned();
        let client_secret = lookup("GITHUB_OAUTH_CLIENT_SECRET")?.trim().to_owned();
        let redirect_uri = Url::parse(lookup("GITHUB_OAUTH_REDIRECT_URI")?.trim()).ok()?;
        // 严格校验回调地址：仅允许 https 或本地调试 http://localhost，禁止嵌入凭据/查询串/片段且路径必须精确匹配 CALLBACK。
        if client_id.is_empty()
            || client_secret.is_empty()
            || !(redirect_uri.scheme() == "https"
                || (redirect_uri.scheme() == "http"
                    && redirect_uri.host_str() == Some("localhost")))
            || !redirect_uri.has_host()
            || !redirect_uri.username().is_empty()
            || redirect_uri.password().is_some()
            || redirect_uri.path() != CALLBACK
            || redirect_uri.query().is_some()
            || redirect_uri.fragment().is_some()
        {
            return None;
        }
        // 加固出站 HTTP 客户端：禁用重定向与环境代理、强制 HTTPS，防止 SSRF 与令牌沿跳转泄露。
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_millis(spec().provider_timeout_ms))
            .user_agent(USER_AGENT)
            .https_only(true)
            .no_proxy()
            .build()
            .ok()?;
        Some(Self {
            client,
            client_id,
            client_secret,
            redirect_uri,
        })
    }

    /// 构造 GitHub OAuth 浏览器授权 URL，附带 PKCE `S256` 挑战、禁用注册及最小空权限 `scope`。
    pub(super) fn authorization_url(&self, state: &str, verifier: &str) -> Url {
        let mut url = Url::parse(&spec().endpoints.authorize).expect("synchronized GitHub URL");
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        url.query_pairs_mut().extend_pairs([
            ("client_id", self.client_id.as_str()),
            ("redirect_uri", self.redirect_uri.as_str()),
            ("state", state),
            ("code_challenge", &challenge),
            ("code_challenge_method", "S256"),
            ("allow_signup", "false"),
            ("scope", ""),
        ]);
        url
    }

    /// 使用授权码与 PKCE verifier 向 GitHub 核验用户身份，并对整段两步交互施加总超时上限。
    pub(super) async fn verify(&self, code: &str, verifier: &str) -> Option<Identity> {
        tokio::time::timeout(
            Duration::from_millis(spec().provider_timeout_ms),
            self.verify_with(code, verifier, |request| self.receive(request)),
        )
        .await
        .ok()
        .flatten()
    }

    /// 两步身份核验核心实现（可注入 `send` 便于单元测试）：先以 `code` + `verifier` 换取 `access_token`，再请求用户资料并校验字段安全边界。
    pub(super) async fn verify_with<F, Fut>(
        &self,
        code: &str,
        verifier: &str,
        mut send: F,
    ) -> Option<Identity>
    where
        F: FnMut(Request) -> Fut,
        Fut: Future<Output = Option<Vec<u8>>>,
    {
        #[derive(Deserialize)]
        struct Token {
            access_token: String,
        }
        #[derive(Deserialize)]
        struct Profile {
            id: u64,
            login: String,
        }
        // 第一步：向 GitHub token 端点提交表单换取 access_token。
        let exchange = self
            .client
            .post(&spec().endpoints.exchange)
            .header(ACCEPT, "application/json")
            .form(&[
                ("client_id", self.client_id.as_str()),
                ("client_secret", self.client_secret.as_str()),
                ("redirect_uri", self.redirect_uri.as_str()),
                ("code", code),
                ("code_verifier", verifier),
            ])
            .build()
            .ok()?;
        let token: Token = serde_json::from_slice(&send(exchange).await?).ok()?;
        // 校验 access_token 长度与可见安全字符集，防止异常上游返回导致 Authorization 请求头注入。
        if !(1..=2048).contains(&token.access_token.len())
            || !token
                .access_token
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        {
            return None;
        }
        // 第二步：携带 Bearer Token 拉取 GitHub 基础资料并校验 ID 范围与 login 合法性。
        let request = self
            .client
            .get(&spec().endpoints.profile)
            .header(ACCEPT, "application/vnd.github+json")
            .bearer_auth(token.access_token)
            .build()
            .ok()?;
        let Profile { id, login } = serde_json::from_slice(&send(request).await?).ok()?;
        let login = login.trim();
        if !(1..=MAX_SAFE_ID).contains(&id)
            || !(1..=80).contains(&login.chars().count())
            || login.chars().any(char::is_control)
        {
            return None;
        }
        Some(Identity {
            id: id.to_string(),
            login: login.into(),
        })
    }

    /// 执行上游请求并在字节上限 `provider_body_max_bytes` 内流式读取成功响应体，防止超长或分块响应耗尽内存。
    async fn receive(&self, request: Request) -> Option<Vec<u8>> {
        let mut response = self.client.execute(request).await.ok()?;
        let limit = spec().provider_body_max_bytes;
        // 非 2xx 状态码或已声明的 Content-Length 超限时直接快速拒绝。
        if !response.status().is_success()
            || response
                .content_length()
                .is_some_and(|length| length > limit as u64)
        {
            return None;
        }
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            // 逐块检查剩余预算，防御缺失 Content-Length 的 chunked 响应绕过上限。
            if chunk.len() > limit - data.len() {
                return None;
            }
            data.extend_from_slice(&chunk);
        }
        Some(data)
    }
}
