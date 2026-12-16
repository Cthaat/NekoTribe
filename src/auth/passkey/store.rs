// Passkey Oracle 存储与事务执行模块。
// 核心职责：在单条 Oracle 连接上执行 Passkey 挑战表的写入/消费及凭据表的增删改查。
// 事务边界：只读操作（`Ready`/`Owner`/`List`）不开启提交；写操作统一由 `run_write` +
// `finish_transaction` 管控，仅在业务成功结果时提交，失败或业务拒绝一律回滚。
// 安全不变量：挑战带 `issuer = "rust"` 与用途隔离并一次性消费；写/删凭据前均先锁用户行并
// 复核当前会话仍活跃；删除最后一枚 Passkey 时校验账号仍保留密码或 GitHub OAuth 登录方式。
use super::{
    crypto::{counter_increases, restore_credential},
    decode_credential_id, decode_exact, encode, spec, CredentialView, Operation, Outcome,
    StoredProof,
};
use crate::{
    auth::{
        github_oauth::has_link,
        login_methods::{active_session, has_password},
        readiness,
        session_repository::profile_date,
        TokenClaims,
    },
    chat_message_send::write_one,
    db::{
        oracle::{BindMap, DbError},
        row::{row_value, DbRow},
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
};
use webauthn_rs::prelude::{
    COSEKeyType, Credential, DiscoverableAuthentication, PublicKeyCredential, Webauthn,
};

/// 标记由 Rust 后端生成的挑战记录，与同库其他语言后端的序列化状态相互隔离。
const ISSUER: &str = "rust";

/// Passkey 同步数据库执行入口：分发只读查询与需要事务一致性的写入操作。
pub(crate) fn execute(
    connection: &oracle::Connection,
    operation: Operation,
) -> Result<Outcome, DbError> {
    if matches!(&operation, Operation::Ready) {
        return Ok(if readiness::passkey_ready(connection) {
            Outcome::Ready
        } else {
            Outcome::Unavailable
        });
    }
    let tx = OracleTx::new(connection);
    match operation {
        Operation::Owner(user) => {
            let rows = tx.query(&spec().sql.owner, user_bind(user))?;
            match rows.first() {
                // 仅允许启用且状态为 active 的账号发起 Passkey 注册。
                Some(row) if number(row, "IS_ACTIVE")? == 1 && text(row, "STATUS")? == "active" => {
                    let username = text(row, "USERNAME")?;
                    let display_name = row_value(row, "DISPLAY_NAME")
                        .and_then(DbValue::as_str)
                        .filter(|name| !name.is_empty())
                        .unwrap_or(username);
                    // 读取已登记的凭据 ID 作为 excludeCredentials，避免同设备重复绑定。
                    let excluded = tx
                        .query(&spec().sql.credential_list, user_bind(user))?
                        .iter()
                        .map(|row| {
                            decode_credential_id(text(row, "CREDENTIAL_ID")?)
                                .ok_or(DbError::SchemaNotReady)
                        })
                        .collect::<Result<_, _>>()?;
                    Ok(Outcome::Owner {
                        username: username.into(),
                        display_name: display_name.into(),
                        excluded,
                    })
                }
                _ => Ok(Outcome::Invalid),
            }
        }
        Operation::List(user) => {
            let rows = tx.query(&spec().sql.credential_list, user_bind(user))?;
            Ok(Outcome::List(
                rows.iter().map(view).collect::<Result<_, _>>()?,
            ))
        }
        _ => finish_transaction(&tx, run_write(&tx, operation)),
    }
}

/// 统一收敛写事务的提交与回滚策略：
/// 只有五类明确成功的状态变更才执行 `commit`（提交出错时补做回滚），其余分支均显式回滚。
fn finish_transaction(
    tx: &impl Transaction,
    result: Result<Outcome, DbError>,
) -> Result<Outcome, DbError> {
    match result {
        Ok(
            outcome @ (Outcome::Begun
            | Outcome::Taken(_)
            | Outcome::Added(_)
            | Outcome::Used
            | Outcome::Removed),
        ) => {
            if let Err(error) = tx.commit() {
                let _ = tx.rollback();
                return Err(error);
            }
            Ok(outcome)
        }
        result => {
            tx.rollback()?;
            result
        }
    }
}

/// 在事务上下文内分派所有会修改挑战表或凭据表的操作。
fn run_write(tx: &impl Transaction, operation: Operation) -> Result<Outcome, DbError> {
    let sql = &spec().sql;
    match operation {
        Operation::Begin { id, session, proof } => {
            // 注册挑战需先复核会话在数据库中仍未注销/过期，再顺带清理历史过期挑战。
            if let Some(claims) = &session {
                if !active_session(tx, claims)? {
                    return Ok(Outcome::Invalid);
                }
            }
            tx.execute(&sql.challenge_prune, BindMap::new())?;
            let owner = session.map(|claims| (claims.user_id, claims.session_id));
            let mut binds = challenge_binds(id, owner);
            binds.insert("challenge".into(), DbValue::String(proof.challenge));
            binds.insert("engine_state".into(), DbValue::String(proof.engine_state));
            binds.insert("ttl_seconds".into(), DbValue::I64(spec().ttl_seconds));
            write_one(tx, &sql.challenge_insert, binds)?;
            Ok(Outcome::Begun)
        }
        Operation::Take { id, owner } => {
            // 行锁查询并立即删除，确保并发验证同一 challenge_id 仅能成功消费一次。
            let rows = tx.query(&sql.challenge_lock, challenge_binds(id.clone(), owner))?;
            let Some(row) = rows.first() else {
                return Ok(Outcome::Invalid);
            };
            // Nullable engine state allows other runtimes to use their own
            // representation. A Rust challenge is consumed even if unusable.
            let proof = StoredProof {
                challenge: text(row, "CHALLENGE")?.into(),
                engine_state: row_value(row, "ENGINE_STATE")
                    .and_then(DbValue::as_str)
                    .unwrap_or_default()
                    .into(),
            };
            write_one(
                tx,
                &sql.challenge_delete,
                BindMap::from([string("challenge_id", id)]),
            )?;
            Ok(Outcome::Taken(proof))
        }
        Operation::Add {
            session,
            credential,
            label,
        } => add(tx, session, credential, label),
        Operation::Use {
            id,
            user,
            engine,
            state,
            proof,
        } => authenticate(tx, id, user, engine, state, proof),
        Operation::Delete { id, session } => delete(tx, id, session),
        _ => Err(DbError::SchemaNotReady),
    }
}

/// 构造挑战表查询/写入的公共绑定参数：有属主会话时用途为 `register`，否则为 `login`。
fn challenge_binds(id: String, owner: Option<(u64, String)>) -> BindMap {
    let purpose = if owner.is_some() { "register" } else { "login" };
    let (user, session) = owner
        .map(|(user, session)| (DbValue::I64(user as i64), DbValue::String(session)))
        .unwrap_or((DbValue::Null, DbValue::Null));
    BindMap::from([
        string("challenge_id", id),
        string("issuer", ISSUER),
        string("purpose", purpose),
        ("owner_user_id".into(), user),
        ("owner_session_id".into(), session),
    ])
}

/// 持久化新注册的 Passkey 凭据，并在写入后回读完整视图。
/// 锁账号行并再次校验当前会话仍有效；若命中 Oracle ORA-00001 唯一键冲突则映射为 `Outcome::Conflict`。
fn add(
    tx: &impl Transaction,
    session: TokenClaims,
    credential: Credential,
    label: String,
) -> Result<Outcome, DbError> {
    let sql = &spec().sql;
    let user = user_bind(session.user_id);
    // 先锁住用户行再校验会话状态，防止在注册期间账号被禁用或会话已被吊销。
    if tx.query(&sql.lock_owner, user.clone())?.is_empty() || !active_session(tx, &session)? {
        return Ok(Outcome::Invalid);
    }
    let COSEKeyType::EC_EC2(key) = credential.cred.key else {
        return Err(DbError::SchemaNotReady);
    };
    let id = encode(&credential.cred_id);
    let mut binds = user.clone();
    binds.extend([
        string("credential_id", &id),
        string("public_x", encode(&key.x)),
        string("public_y", encode(&key.y)),
        integer("sign_count", i64::from(credential.counter)),
        integer("backup_eligible", i64::from(credential.backup_eligible)),
        integer("backed_up", i64::from(credential.backup_state)),
        string("label", label),
    ]);
    if let Err(error) = write_one(tx, &sql.credential_insert, binds) {
        // ORA-00001 表示相同 credential_id 已被登记，转换为业务冲突结果。
        return if matches!(&error, DbError::Oracle(e) if e.db_error().is_some_and(|e| e.code() == 1))
        {
            Ok(Outcome::Conflict)
        } else {
            Err(error)
        };
    }
    let rows = tx.query(
        &sql.credential_read,
        BindMap::from([string("credential_id", id)]),
    )?;
    let credential = rows.first().ok_or(DbError::SchemaNotReady)?;
    Ok(Outcome::Added(view(credential)?))
}

/// 在事务内完成可发现登录的公钥验签与凭据状态推进：
/// 核对凭据归属 `user` -> 还原公钥并验签 -> 校验 UV/计数器递增/备份标志不变式 -> 更新计数与最近使用时间。
fn authenticate(
    tx: &impl Transaction,
    id: String,
    user: u64,
    engine: Webauthn,
    state: DiscoverableAuthentication,
    proof: PublicKeyCredential,
) -> Result<Outcome, DbError> {
    let sql = &spec().sql;
    let rows = tx.query(
        &sql.credential_read,
        BindMap::from([string("credential_id", &id)]),
    )?;
    let Some(row) = rows.first() else {
        return Ok(Outcome::Invalid);
    };
    // 校验断言携带的 user handle 与凭据记录的实际归属用户一致。
    if number(row, "USER_ID")? != user as i64 {
        return Ok(Outcome::Invalid);
    }
    let credential = read_credential(row)?;
    let Ok(result) = engine.finish_discoverable_authentication_v2(&proof, state, &credential)
    else {
        return Ok(Outcome::Invalid);
    };
    // 严格校验 WebAuthn 安全不变量：必须经过用户验证、计数器合法推进、`backup_eligible` 不可漂移，
    // 且 `backup_state` 为真时 `backup_eligible` 必为真。
    if !result.user_verified()
        || !counter_increases(credential.counter, result.counter())
        || credential.backup_eligible != result.backup_eligible()
        || (result.backup_state() && !result.backup_eligible())
    {
        return Ok(Outcome::Invalid);
    }
    let mut binds = user_bind(user);
    binds.extend([
        string("credential_id", id),
        integer("sign_count", i64::from(result.counter())),
        integer("backed_up", i64::from(result.backup_state())),
    ]);
    write_one(tx, &sql.credential_use, binds)?;
    Ok(Outcome::Used)
}

/// 从数据库行解码凭据 ID、32 字节 EC2 公钥坐标及计数器/备份标志，重建 `Credential`。
fn read_credential(row: &DbRow) -> Result<Credential, DbError> {
    let id = decode_credential_id(text(row, "CREDENTIAL_ID")?).ok_or(DbError::SchemaNotReady)?;
    let x = decode_exact(text(row, "PUBLIC_X")?, 32).ok_or(DbError::SchemaNotReady)?;
    let y = decode_exact(text(row, "PUBLIC_Y")?, 32).ok_or(DbError::SchemaNotReady)?;
    let counter = u32::try_from(number(row, "SIGN_COUNT")?).map_err(|_| DbError::SchemaNotReady)?;
    let backup_eligible = number(row, "BACKUP_ELIGIBLE")? == 1;
    let backup_state = number(row, "BACKED_UP")? == 1;
    Ok(restore_credential(
        id,
        x,
        y,
        counter,
        backup_eligible,
        backup_state,
    ))
}

/// 在用户行锁保护下删除指定 Passkey：
/// 并发删除或解绑其他登录方式时通过锁用户行串行化检查，确保账号至少保留一种登录手段。
fn delete(tx: &impl Transaction, id: String, session: TokenClaims) -> Result<Outcome, DbError> {
    let sql = &spec().sql;
    let mut user = user_bind(session.user_id);
    let owners = tx.query(&sql.lock_owner, user.clone())?;
    let Some(owner) = owners.first() else {
        return Ok(Outcome::Invalid);
    };
    if !active_session(tx, &session)? {
        return Ok(Outcome::Invalid);
    }
    let credentials = tx.query(&sql.credential_list, user.clone())?;
    if !credentials
        .iter()
        .any(|row| text(row, "CREDENTIAL_ID").is_ok_and(|stored| stored == id))
    {
        return Ok(Outcome::Missing);
    }
    // 若仅剩最后 1 枚 Passkey，且既未设置有效密码也未绑定 GitHub OAuth，则禁止删除以防账号锁死。
    if credentials.len() == 1 && !has_password(owner) && !has_link(tx, session.user_id)? {
        return Ok(Outcome::Conflict);
    }
    user.extend([string("credential_id", id)]);
    write_one(tx, &sql.credential_delete, user)?;
    Ok(Outcome::Removed)
}

/// 将数据库凭据行映射为对外返回的 `CredentialView`，并统一格式化时间字段。
fn view(row: &DbRow) -> Result<CredentialView, DbError> {
    Ok(CredentialView {
        credential_id: text(row, "CREDENTIAL_ID")?.into(),
        label: text(row, "LABEL")?.into(),
        created_at: profile_date(text(row, "CREATED_AT")?),
        last_used_at: row_value(row, "LAST_USED_AT")
            .and_then(DbValue::as_str)
            .map(profile_date),
    })
}

/// 从 `DbRow` 提取必需的字符串列，缺失或类型不匹配视为底层 Schema 异常。
fn text<'a>(row: &'a DbRow, key: &str) -> Result<&'a str, DbError> {
    row_value(row, key)
        .and_then(DbValue::as_str)
        .ok_or(DbError::SchemaNotReady)
}

/// 从 `DbRow` 提取必需的整型列，缺失或类型不匹配视为底层 Schema 异常。
fn number(row: &DbRow, key: &str) -> Result<i64, DbError> {
    row_value(row, key)
        .and_then(DbValue::as_i64)
        .ok_or(DbError::SchemaNotReady)
}

/// 构造字符串类型的 SQL 命名绑定键值对。
fn string(key: &str, value: impl Into<String>) -> (String, DbValue) {
    (key.into(), DbValue::String(value.into()))
}

/// 构造整型（`i64`）的 SQL 命名绑定键值对。
fn integer(key: &str, value: i64) -> (String, DbValue) {
    (key.into(), DbValue::I64(value))
}

/// 构造仅包含 `:user_id` 的绑定参数表。
fn user_bind(user: u64) -> BindMap {
    BindMap::from([integer("user_id", user as i64)])
}
