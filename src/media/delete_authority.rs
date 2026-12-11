//! Trusted deployment bridge. The helper owns the durable namespace reservation and audit
//! record. It must arbitrate every writer and fence the physical operation against the
//! committed Oracle epoch; a Rust process lock cannot supply either guarantee.
use serde::{Deserialize, Serialize};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct Object {
    pub store_kind: String,
    pub store_id: String,
    pub object_key: String,
    pub owner_id: i64,
    pub media_id: i64,
    pub object_role: String,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct Identity {
    pub identity_kind: String,
    pub identity_value: String,
}

impl Identity {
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

#[derive(Serialize)]
struct Request<'a> {
    operation: &'a str,
    tuple: &'a Object,
    lease_epoch: i64,
    identity: Option<&'a Identity>,
    #[serde(skip_serializing_if = "Option::is_none")]
    historical_url: Option<&'a str>,
}
#[derive(Deserialize)]
struct Answer {
    tuple: Object,
    lease_epoch: i64,
    result: String,
    identity: Option<Identity>,
    witness: Option<String>,
}

enum Failure {
    Unknown,
    Transient,
}

fn call(request: Request<'_>) -> Result<Answer, Failure> {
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
    if response.tuple != *request.tuple || response.lease_epoch != request.lease_epoch {
        return Err(Failure::Unknown);
    }
    Ok(response)
}
fn witnessed(answer: &Answer) -> bool {
    answer
        .witness
        .as_deref()
        .is_some_and(|w| !w.trim().is_empty() && w.len() <= 1024)
}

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

pub(super) enum Disposition {
    Done,
    Held,
    Retry,
}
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
