//! Trusted deployment bridge. The helper owns the durable namespace reservation and audit
//! record. It must arbitrate every writer and fence the physical operation against the
//! committed Oracle epoch; a Rust process lock cannot supply either guarantee.
// 外部删除仲裁桥接模块：通过 stdin/stdout JSON 协议调用部署环境提供的可信仲裁程序
// （路径由 NEKOTRIBE_B13_DELETE_AUTHORITY 指定），在 media::delete_outbox 入队时完成对象代际预留，
// 并在后台回收时依据 Oracle 租约纪元（lease_epoch）围栏执行幂等物理删除。
use serde::{Deserialize, Serialize};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
};

/// 待仲裁删除对象的唯一标识六元组，仲裁请求与响应必须完整回显并严格一致。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct Object {
    pub store_kind: String,
    pub store_id: String,
    pub object_key: String,
    pub owner_id: i64,
    pub media_id: i64,
    pub object_role: String,
}

/// 物理对象的代际/内容凭证（S3 版本号或受围栏保护的 SHA-256），用于防止误删被覆盖的新对象。
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct Identity {
    pub identity_kind: String,
    pub identity_value: String,
}

impl Identity {
    /// 校验凭证格式与存储后端类型是否匹配：S3 版本号不能为 null 或含控制字符，SHA-256 须为 64 位小写十六进制。
    pub fn valid(&self, store: &str) -> bool {
        let value = &self.identity_value;
        match self.identity_kind.as_str() {
            "s3-version" => {
                store == "s3"
                    && !value.trim().is_empty()
                    && value.len() <= 1024
                    && !value.trim().eq_ignore_ascii_case("null")
                    && !value.chars().any(char::is_control)
            }
            "fenced-sha256" => {
                value.len() == 64
                    && value
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            }
            _ => false,
        }
    }
}

/// 发送给外部删除仲裁器的 JSON 请求体。
#[derive(Serialize)]
struct Request<'a> {
    operation: &'a str,
    tuple: &'a Object,
    lease_epoch: i64,
    identity: Option<&'a Identity>,
    #[serde(skip_serializing_if = "Option::is_none")]
    historical_url: Option<&'a str>,
}
/// 外部删除仲裁器返回的 JSON 回执，包含回显的对象标识、纪元、执行结果与审计见证。
#[derive(Deserialize)]
struct Answer {
    tuple: Object,
    lease_epoch: i64,
    result: String,
    identity: Option<Identity>,
    witness: Option<String>,
}

/// IPC 调用失败分类：`Unknown` 表示协议/配置异常须保守挂起，`Transient` 表示瞬时故障可重试。
enum Failure {
    Unknown,
    Transient,
}

/// 在阻塞线程中以 5 秒超时调用外部仲裁二进制。
/// 清空子进程环境变量并启用 `kill_on_drop`，限制响应体不超过 8 KiB，并校验回显的 `tuple` 与 `lease_epoch`。
fn call(request: Request<'_>) -> Result<Answer, Failure> {
    // 仅接受环境变量提供的绝对路径，防止通过 PATH 劫持仲裁二进制。
    let path = std::env::var_os("NEKOTRIBE_B13_DELETE_AUTHORITY")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or(Failure::Unknown)?;
    let input = serde_json::to_vec(&request).map_err(|_| Failure::Unknown)?;
    // All entry points run on an Oracle blocking thread. A killed/timed-out client is
    // never a rollback witness and cannot release the persistent reservation.
    let response = tokio::runtime::Handle::current().block_on(async {
        tokio::time::timeout(Duration::from_secs(5), async {
            let mut child = Command::new(path)
                .env_clear()
                .kill_on_drop(true)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|_| Failure::Unknown)?;
            let mut stdin = child.stdin.take().ok_or(Failure::Unknown)?;
            stdin
                .write_all(&input)
                .await
                .map_err(|_| Failure::Transient)?;
            drop(stdin);
            let mut output = Vec::new();
            // 读取上限设为 8193 字节，用于精确区分正常载荷与超出 8 KiB 的异常输出。
            child
                .stdout
                .take()
                .ok_or(Failure::Unknown)?
                .take(8193)
                .read_to_end(&mut output)
                .await
                .map_err(|_| Failure::Transient)?;
            if output.len() > 8192 {
                return Err(Failure::Unknown);
            }
            if !child
                .wait()
                .await
                .map_err(|_| Failure::Transient)?
                .success()
            {
                return Err(Failure::Transient);
            }
            serde_json::from_slice::<Answer>(&output).map_err(|_| Failure::Unknown)
        })
        .await
        .map_err(|_| Failure::Transient)?
    })?;
    // 强制校验仲裁器回显的对象六元组与租约纪元与请求完全一致，防止错配应答。
    if response.tuple != *request.tuple || response.lease_epoch != request.lease_epoch {
        return Err(Failure::Unknown);
    }
    Ok(response)
}
/// 校验仲裁器响应携带了非空且不超过 1024 字节的审计见证标记。
fn witnessed(answer: &Answer) -> bool {
    answer
        .witness
        .as_deref()
        .is_some_and(|w| !w.trim().is_empty() && w.len() <= 1024)
}

/// 在删除 Outbox 入队阶段请求仲裁器预留对象命名空间并返回代际凭证。
/// 仅当仲裁结果明确为 `proven`、带有审计见证且凭证合法时才返回 `Some(Identity)`。
pub(super) fn reserve(tuple: &Object, historical_url: Option<&str>) -> Option<Identity> {
    let answer = call(Request {
        operation: "prove_reserve",
        tuple,
        lease_epoch: 0,
        identity: None,
        historical_url,
    })
    .ok()?;
    if answer.result != "proven" || !witnessed(&answer) {
        return None;
    }
    answer
        .identity
        .filter(|identity| identity.valid(&tuple.store_kind))
}

/// 物理删除执行后的状态处置：`Done` 完成归档、`Held` 挂起保留、`Retry` 稍后重试。
pub(super) enum Disposition {
    Done,
    Held,
    Retry,
}
/// 按提交的租约纪元与代际凭证请求仲裁器执行条件删除（`delete_if_owned`）。
/// 只有明确返回 `removed`/`already-absent`、具备见证且回显同一凭证时才确认完成，其余不明情况一律保守置为 `Held`。
pub(super) fn remove(tuple: &Object, epoch: i64, identity: &Identity) -> Disposition {
    if !identity.valid(&tuple.store_kind) {
        return Disposition::Held;
    }
    match call(Request {
        operation: "delete_if_owned",
        tuple,
        lease_epoch: epoch,
        identity: Some(identity),
        historical_url: None,
    }) {
        Ok(a)
            if matches!(a.result.as_str(), "removed" | "already-absent")
                && witnessed(&a)
                && a.identity.as_ref() == Some(identity) =>
        {
            Disposition::Done
        }
        Ok(a) if a.result == "transient" => Disposition::Retry,
        Err(Failure::Transient) => Disposition::Retry,
        _ => Disposition::Held,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generation_proofs_are_store_specific_and_lossless() {
        let version = |v: &str| Identity {
            identity_kind: "s3-version".into(),
            identity_value: v.into(),
        };
        assert!(version("generation-42").valid("s3"));
        assert!(!version("generation-42").valid("local"));
        for invalid in ["", "null", " NULL ", "bad\nversion"] {
            assert!(!version(invalid).valid("s3"))
        }
        let digest = |v: String| Identity {
            identity_kind: "fenced-sha256".into(),
            identity_value: v,
        };
        assert!(digest("af".repeat(32)).valid("local"));
        assert!(!digest("AF".repeat(32)).valid("s3"));
    }
}
