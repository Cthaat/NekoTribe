// 文件职责：实现 OTP 邮箱验证码的签发、校验 HTTP 端点以及基于 `lettre` 的 TLS SMTP 邮件发送抽象。
// 核心流程：create_otp 校验参数与发送限流 -> 拒绝采样生成 6 位随机码与 UUIDv4 标识 -> 落库 bcrypt 哈希并发送邮件；verify_otp 查回未过期记录 -> 扣减尝试配额 -> 核对 bcrypt 哈希并标记已验证。
// 上下游交互：上游服务于注册、密码重置、换绑邮箱的 OTP 接口，登录提醒复用 OtpMailer::send_login_alert；下游依赖 OtpSendLimit、OtpAttemptLimit 与 session_repository。
// 关键不变量：验证码生成采用拒绝采样消除模 10 偏差；SmtpConfig 的 Debug 脱敏防止密码泄露，发送前阻断 CRLF 注入并对 HTML 转义；尝试限流在确认记录有效后、bcrypt 验证前扣减。
use crate::{
    auth::{
        login::{js_trim, request_body, scalar},
        otp_attempt_limit::{require_otp_attempt, OtpAttemptLimit},
        otp_send_limit::OtpSendLimit,
        sessions::NativeState,
    },
    httpx::{errors::ApiError, response::V2Response},
};
use axum::{
    body::{to_bytes, Body},
    extract::{Extension, State},
    http::{header::RETRY_AFTER, HeaderValue, Request, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use lettre::{
    message::MultiPart, transport::smtp::authentication::Credentials, AsyncSmtpTransport,
    AsyncTransport, Message, Tokio1Executor,
};
use serde_json::{json, Value};
use std::{future::Future, pin::Pin, time::Duration};

/// 待写入 `n_auth_otp_events` 表的单次 OTP 发送事件载荷。
#[derive(Clone)]
pub struct OtpEvent {
    pub sequence: u64,
    pub account: String,
    pub kind: String,
    pub channel: String,
    pub hash: String,
    pub id: String,
    pub expires: String,
}
/// 异步邮件发送 Future 类型别名。
pub type MailFuture<'a> = Pin<Box<dyn Future<Output = Result<(), ()>> + Send + 'a>>;
/// 邮件投递抽象接口，便于生产注入 `SmtpConfig`、测试注入内存替身。
pub trait OtpMailer: Send + Sync {
    /// 向指定收件人发送 6 位一次性验证码邮件。
    fn send<'a>(&'a self, to: &'a str, code: &'a str) -> MailFuture<'a>;
    /// 发送异地/新设备登录安全提醒邮件，默认返回失败表示未实现。
    fn send_login_alert<'a>(
        &'a self,
        _to: &'a str,
        _message: &'a str,
        _ip: &'a str,
        _agent: &'a str,
    ) -> MailFuture<'a> {
        Box::pin(async { Err(()) })
    }
}
/// SMTP 中继连接配置；测试构建支持注入自定义根证书校验本地 TLS 模拟服务器。
#[derive(Clone, Default, PartialEq, Eq)]
pub struct SmtpConfig {
    host: String,
    port: String,
    user: String,
    password: String,
    #[cfg(test)]
    test_ca: Option<Vec<u8>>,
}
// 手动实现脱敏 Debug，避免配置对象被日志打印时暴露 SMTP 密码。
impl std::fmt::Debug for SmtpConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SmtpConfig [redacted]")
    }
}
// SMTP 配置加载逻辑。
impl SmtpConfig {
    /// 从环境变量查找函数加载 SMTP 配置，优先读取 `NUXT_*` 前缀以兼容 Nuxt 侧部署变量，缺失时回退无前缀键名。
    pub fn from_lookup(get: &impl Fn(&str) -> Option<String>) -> Self {
        let get_value = |key: &str| {
            get(&format!("NUXT_{key}"))
                .or_else(|| get(key))
                .unwrap_or_default()
        };
        Self {
            host: get_value("SMTP_HOST"),
            port: get_value("SMTP_PORT"),
            user: get_value("SMTP_USER"),
            password: get_value("SMTP_PASS"),
            #[cfg(test)]
            test_ca: None,
        }
    }
}
// 基于 SMTP 中继的 OtpMailer 生产实现。
impl OtpMailer for SmtpConfig {
    fn send<'a>(&'a self, to: &'a str, code: &'a str) -> MailFuture<'a> {
        Box::pin(async move {
            self.send_mail(
                to,
                "Your verification code",
                format!("Your verification code is {code}"),
                format!("<p>Your verification code is <strong>{code}</strong></p>"),
            )
            .await
        })
    }

    fn send_login_alert<'a>(
        &'a self,
        to: &'a str,
        message: &'a str,
        ip: &'a str,
        agent: &'a str,
    ) -> MailFuture<'a> {
        Box::pin(async move {
            let advice = "如果这不是你本人操作，请尽快修改密码并注销其他设备。";
            self.send_mail(
                to,
                crate::auth::login::LOGIN_ALERT_TITLE,
                format!("{message}\nIP: {ip}\nUser-Agent: {agent}\n{advice}"),
                format!(
                    "<p>{}</p><p><strong>IP:</strong> {}</p><p><strong>User-Agent:</strong> {}</p><p>{advice}</p>",
                    escape_html(message),
                    escape_html(ip),
                    escape_html(agent),
                ),
            )
            .await
        })
    }
}

/// 对 HTML 邮件中嵌入的不可信字段（如 User-Agent、IP）做实体转义，防止邮件客户端脚本/标签注入。
fn escape_html(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

// 底层 SMTP TLS 邮件投递实现。
impl SmtpConfig {
    /// 组装纯文本 + HTML 多部分邮件并通过带 15 秒超时与 TLS 校验的异步 SMTP 连接投递。
    async fn send_mail(
        &self,
        to: &str,
        subject: &str,
        text: String,
        html: String,
    ) -> Result<(), ()> {
        // 拦截空凭据及主机名/收发件人中的换行或斜杠字符，防御 SMTP 命令与邮件头注入。
        if self.host.is_empty()
            || self.user.is_empty()
            || self.password.is_empty()
            || self.host.contains(['/', '\r', '\n'])
            || to.contains(['\r', '\n'])
            || self.user.contains(['\r', '\n'])
        {
            return Err(());
        }
        let port = self.port.parse::<u16>().map_err(|_| ())?;
        if port == 0 {
            return Err(());
        }
        let message = Message::builder()
            .from(self.user.parse().map_err(|_| ())?)
            .to(to.parse().map_err(|_| ())?)
            .subject(subject)
            .multipart(MultiPart::alternative_plain_html(text, html))
            .map_err(|_| ())?;
        #[allow(unused_mut)]
        let mut builder = AsyncSmtpTransport::<Tokio1Executor>::relay(&self.host)
            .map_err(|_| ())?
            .port(port)
            .timeout(Some(Duration::from_secs(15)))
            .credentials(Credentials::new(self.user.clone(), self.password.clone()));
        #[cfg(test)]
        if let Some(cert) = &self.test_ca {
            use lettre::transport::smtp::client::{Certificate, Tls, TlsParameters};
            let ca = Certificate::from_der(cert.clone()).map_err(|_| ())?;
            let tls = TlsParameters::builder(self.host.clone())
                .add_root_certificate(ca)
                .build()
                .map_err(|_| ())?;
            builder = builder.tls(Tls::Wrapper(tls));
        }
        let transport = builder.build();
        // 外层施加 15 秒硬超时，避免底层网络挂起拖垮请求协程。
        tokio::time::timeout(Duration::from_secs(15), transport.send(message))
            .await
            .map_err(|_| ())?
            .map_err(|_| ())?;
        Ok(())
    }
}
/// 使用 CSPRNG 与拒绝采样（仅保留 `< 250` 的字节再模 10）生成无分布偏差的 6 位数字验证码。
fn random_code() -> Result<String, ApiError> {
    let mut code = String::with_capacity(6);
    while code.len() < 6 {
        let mut bytes = [0u8; 16];
        getrandom::fill(&mut bytes).map_err(|_| server_error())?;
        for byte in bytes {
            if byte < 250 {
                code.push(char::from(b'0' + byte % 10));
                if code.len() == 6 {
                    break;
                }
            }
        }
    }
    Ok(code)
}
/// 生成 RFC 4122 v4 格式的 `otp_<uuid>` 校验标识。
fn random_id() -> Result<String, ApiError> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| server_error())?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(format!("otp_{}", uuid::Uuid::from_bytes(bytes)))
}

/// 从请求体提取并校验必填标量字段，按 JS 规则去空白后为空则返回 400 错误。
pub(crate) fn required(body: &Value, key: &str) -> Result<String, ApiError> {
    let value = scalar(body.get(key));
    let value = js_trim(&value);
    if value.is_empty() {
        return Err(ApiError::bad_request(format!("{key} 不能为空")));
    };
    Ok(value.to_owned())
}
/// 返回统一 500 服务端内部错误。
fn server_error() -> ApiError {
    ApiError::server_error("服务器内部错误")
}
/// 处理 OTP 发送请求：校验用途与渠道、执行发送限流（超限附带 `Retry-After`）、生成并存储 bcrypt 哈希后发信。
pub(crate) async fn create_otp(
    State(state): State<NativeState>,
    limiter: Option<Extension<OtpSendLimit>>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let (parts, body) = request.into_parts();
    let bytes = to_bytes(body, 1024 * 1024)
        .await
        .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    let body = request_body(&parts.headers, &bytes)?;
    let account = required(&body, "account")?;
    let kind = required(&body, "type")?;
    if !["register", "password_reset", "change_email"].contains(&kind.as_str()) {
        return Err(ApiError::bad_request("type 参数错误"));
    }
    let channel = match body.get("channel") {
        Some(Value::String(_) | Value::Number(_) | Value::Bool(_)) => scalar(body.get("channel")),
        _ => "email".into(),
    };
    if channel != "email" && channel != "sms" {
        return Err(ApiError::bad_request("channel 参数错误"));
    }
    if channel == "sms" {
        return Err(ApiError::new(
            axum::http::StatusCode::NOT_IMPLEMENTED,
            50101,
            "短信验证码暂不可用",
        ));
    }
    // 注册与换绑邮箱要求新邮箱严格符合邮箱格式；密码重置允许历史兼容账号入参。
    if kind != "password_reset" {
        crate::auth::input::require_new_email(&account)?;
    }
    let unavailable = || {
        ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            50301,
            "服务暂不可用，请稍后重试。",
        )
    };
    // 发送限流器采用 fail-closed 策略：未注入、后端异常或返回异常等待秒数（>3600s）均返回 503。
    let Extension(limiter) = limiter.ok_or_else(unavailable)?;
    let retry = limiter
        .0
        .reserve(&account)
        .await
        .map_err(|_| unavailable())?;
    if retry > 3600 {
        return Err(unavailable());
    }
    if retry > 0 {
        let mut response = ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            42901,
            "验证码发送过于频繁，请稍后重试",
        )
        .into_response();
        response.headers_mut().insert(
            RETRY_AFTER,
            HeaderValue::from_str(&retry.to_string()).map_err(|_| unavailable())?,
        );
        return Ok(response);
    }
    let code = random_code()?;
    let id = random_id()?;
    let expires = (chrono::Utc::now() + chrono::Duration::seconds(300))
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let sequence = state
        .repository
        .otp_next_id()
        .await
        .map_err(|_| server_error())?;
    let password = code.clone();
    // 使用 cost=10 在阻塞线程池计算验证码哈希，避免在数据库存储明文 OTP。
    let hash = tokio::task::spawn_blocking(move || bcrypt::hash(password, 10))
        .await
        .map_err(|_| server_error())?
        .map_err(|_| server_error())?;
    let event = OtpEvent {
        sequence,
        account: account.clone(),
        kind,
        channel,
        hash,
        id: id.clone(),
        expires: expires.clone(),
    };
    // 先落库再发信，确保用户收到邮件立即提交校验时数据库记录已可见。
    state
        .repository
        .otp_insert(&event)
        .await
        .map_err(|_| server_error())?;
    state
        .otp_mailer
        .send(&account, &code)
        .await
        .map_err(|_| server_error())?;
    Ok(Json(V2Response::ok(
        json!({"account":account,"verification_id":id,"expires_at":expires}),
    ))
    .into_response())
}
/// 处理 OTP 校验请求：先确认未过期记录存在，再扣除尝试次数配额并校验 bcrypt 哈希，通过后标记已验证。
pub(crate) async fn verify_otp(
    State(state): State<NativeState>,
    limiter: Option<Extension<OtpAttemptLimit>>,
    request: Request<Body>,
) -> Result<Response, ApiError> {
    let (parts, body) = request.into_parts();
    let bytes = to_bytes(body, 1024 * 1024)
        .await
        .map_err(|_| ApiError::bad_request("请求体必须是 JSON 对象"))?;
    let body = request_body(&parts.headers, &bytes)?;
    let account = required(&body, "account")?;
    let kind = required(&body, "type")?;
    if !["register", "password_reset", "change_email"].contains(&kind.as_str()) {
        return Err(ApiError::bad_request("type 参数错误"));
    }
    let id = required(&body, "verification_id")?;
    let code = required(&body, "code")?;
    let hash = state
        .repository
        .otp_lookup(&account, &kind, &id)
        .await
        .map_err(|_| server_error())?
        .ok_or_else(|| ApiError::bad_request("验证码不存在或已过期"))?;
    // 在昂贵的 bcrypt 校验前扣减单 verification_id 尝试次数，防御 6 位数字暴力枚举。
    require_otp_attempt(limiter, &id).await?;
    let valid = tokio::task::spawn_blocking(move || bcrypt::verify(code, &hash).unwrap_or(false))
        .await
        .map_err(|_| server_error())?;
    if !valid {
        return Err(ApiError::unauthorized("验证码错误"));
    }
    state
        .repository
        .otp_mark(&id)
        .await
        .map_err(|_| server_error())?;
    let at = state
        .repository
        .otp_verified_at(&id)
        .await
        .map_err(|_| server_error())?
        .unwrap_or_else(|| chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
    Ok(Json(V2Response::ok(
        json!({"account":account,"verified":true,"verified_at":at}),
    ))
    .into_response())
}

// 本地 TLS 模拟 SMTP 服务器集成测试，验证自定义 CA 信任链与不可信证书拒绝行为。
#[cfg(test)]
mod smtp_tests {
    use super::*;
    use rustls::{
        pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer},
        ServerConfig, ServerConnection, StreamOwned,
    };
    use std::{
        io::{BufRead, BufReader, Write},
        net::TcpListener,
        sync::Arc,
        thread,
    };
    const CERT: &[u8] = include_bytes!("../../tests/fixtures/smtp/cert.der");
    const KEY: &[u8] = include_bytes!("../../tests/fixtures/smtp/key.der");
    fn mock_server() -> (u16, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let task = thread::spawn(move || {
            let config = ServerConfig::builder()
                .with_no_client_auth()
                .with_single_cert(
                    vec![CertificateDer::from(CERT.to_vec())],
                    PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(KEY.to_vec())),
                )
                .unwrap();
            let (tcp, _) = listener.accept().unwrap();
            tcp.set_read_timeout(Some(Duration::from_secs(15))).unwrap();
            tcp.set_write_timeout(Some(Duration::from_secs(15)))
                .unwrap();
            let stream = StreamOwned::new(ServerConnection::new(Arc::new(config)).unwrap(), tcp);
            let mut io = BufReader::new(stream);
            if io.get_mut().write_all(b"220 localhost test\r\n").is_err() {
                return String::new();
            }
            let mut result = String::new();
            let mut data = false;
            loop {
                let mut line = String::new();
                if io.read_line(&mut line).unwrap_or(0) == 0 {
                    break;
                };
                result.push_str(&line);
                let response = if data {
                    if line == ".\r\n" {
                        data = false;
                        Some("250 queued\r\n")
                    } else {
                        None
                    }
                } else if line.starts_with("EHLO ") {
                    Some("250-localhost\r\n250 AUTH PLAIN\r\n")
                } else if line.starts_with("AUTH PLAIN ") {
                    Some("235 authenticated\r\n")
                } else if line.starts_with("MAIL FROM:") || line.starts_with("RCPT TO:") {
                    Some("250 ok\r\n")
                } else if line.starts_with("DATA") {
                    data = true;
                    Some("354 send data\r\n")
                } else if line.starts_with("QUIT") {
                    let _ = io.get_mut().write_all(b"221 bye\r\n");
                    break;
                } else {
                    Some("500 unsupported\r\n")
                };
                if let Some(response) = response {
                    if io.get_mut().write_all(response.as_bytes()).is_err() {
                        break;
                    }
                }
            }
            result
        });
        (port, task)
    }
    #[tokio::test]
    async fn smtp_uses_verified_tls_and_delivers_to_fake_server() {
        let (port, task) = mock_server();
        let smtp = SmtpConfig {
            host: "localhost".into(),
            port: port.to_string(),
            user: "sender@example.test".into(),
            password: "synthetic-mail-password".into(),
            test_ca: Some(CERT.to_vec()),
        };
        assert!(!format!("{smtp:?}").contains("synthetic-mail-password"));
        assert!(smtp.send("recipient@example.test", "123456").await.is_ok());
        let transcript = task.join().unwrap();
        assert!(transcript.contains("RCPT TO:<recipient@example.test>"));
        assert!(transcript.contains("Your verification code is 123456"));
    }
    #[tokio::test]
    async fn smtp_rejects_untrusted_certificate() {
        let (port, task) = mock_server();
        let smtp = SmtpConfig {
            host: "localhost".into(),
            port: port.to_string(),
            user: "sender@example.test".into(),
            password: "synthetic-mail-password".into(),
            test_ca: None,
        };
        assert!(smtp.send("recipient@example.test", "123456").await.is_err());
        let _ = task.join().unwrap();
    }
}
