// 文件职责：实现 GitHub OAuth 流程状态机与账号绑定的 Oracle 事务持久化层。
// 核心流程：execute() 分流只读检查/查询与写事务，写路径经 run() 统一管理 commit/rollback，覆盖发起、回调认领、身份记录、流程消费与安全解绑。
// 上下游交互：上游由 session_repository 调度 execute()；has_link() 暴露给 crate::auth 登录方式保护逻辑；SQL 语句来自共享契约 spec().sql。
// 关键不变量：写操作仅在业务显式返回 (outcome, true) 时提交，任何拒绝或异常均回滚；解绑前强制校验用户仍具备密码或 Passkey，杜绝最后一种登录方式被移除。
use super::{spec, Flow, Identity, Link, Operation, Outcome};
use crate::{
    auth::{
        login_methods::{active_session, has_password, missing_table},
        passkey::active_owner_sql,
        readiness,
        session_repository::profile_date,
        TokenClaims,
    },
    chat_message_send::write_one,
    db::{
        oracle::{BindMap, DbError},
        row::DbRow,
        tx::{OracleTx, Transaction},
        value::DbValue,
    },
};

/// GitHub OAuth 存储层入口：分流就绪检测、只读查询与需要事务边界保护的状态机写操作。
pub(crate) fn execute(
    connection: &oracle::Connection,
    operation: Operation,
) -> Result<Outcome, DbError> {
    if matches!(operation, Operation::Ready) {
        return Ok(if readiness::github_oauth_ready(connection) {
            Outcome::Ready
        } else {
            Outcome::Unavailable
        });
    }
    let tx = OracleTx::new(connection);
    if let Operation::Read(user) = operation {
        let rows = tx.query(&spec().sql.link_for_user, user_bind(user))?;
        return Ok(Outcome::Link(rows.first().map(link).transpose()?));
    }
    run(&tx, operation)
}

/// 在给定 `Transaction` 上执行写操作并根据业务返回的提交标志统一提交或回滚。
pub(super) fn run(tx: &impl Transaction, operation: Operation) -> Result<Outcome, DbError> {
    match write(tx, operation) {
        Ok((result, true)) => {
            if let Err(error) = tx.commit() {
                // 提交失败时尝试显式回滚以释放连接上的未决锁。
                let _ = tx.rollback();
                return Err(error);
            }
            Ok(result)
        }
        Ok((result, false)) => {
            tx.rollback()?;
            Ok(result)
        }
        Err(error) => {
            tx.rollback()?;
            Err(error)
        }
    }
}

/// 执行单步写状态机逻辑，返回 `(业务结果, 是否需要提交事务)`。
fn write(tx: &impl Transaction, operation: Operation) -> Result<(Outcome, bool), DbError> {
    let sql = &spec().sql;
    match operation {
        Operation::Begin { flow, session } => {
            // 每次发起前先清理过期流程，控制表膨胀并回收失效记录。
            tx.execute(&sql.prune, BindMap::new())?;
            if let Some(claims) = &session {
                // 绑定流程要求发起会话仍处于数据库活跃态。
                if !active_session(tx, claims)? {
                    return Ok((Outcome::Invalid, false));
                }
            }
            begin(tx, flow, session.as_ref())
        }
        Operation::Claim { state_hash } => {
            // 按 state_hash 加行锁查询，保证同一回调 state 仅会被一个并发请求认领。
            let rows = tx.query(
                &sql.callback_lock,
                BindMap::from([string("state_hash", state_hash)]),
            )?;
            let Some(row) = rows.first() else {
                return Ok((Outcome::Invalid, false));
            };
            let flow_id = text(row, "FLOW_ID")?.to_owned();
            let pkce_verifier = text(row, "PKCE_VERIFIER")?.to_owned();
            write_one(
                tx,
                &sql.callback_claim,
                BindMap::from([string("flow_id", &flow_id)]),
            )?;
            Ok((
                Outcome::Claimed {
                    flow_id,
                    pkce_verifier,
                },
                true,
            ))
        }
        Operation::Record { flow_id, identity } => {
            let (status, github_user_id, github_login) = match identity {
                Some(Identity { id, login }) => ("verified", Some(id), Some(login)),
                None => ("failed", None, None),
            };
            let binds = BindMap::from([
                string("flow_id", flow_id),
                string("status", status),
                (
                    "github_user_id".into(),
                    DbValue::from_option_string(github_user_id),
                ),
                (
                    "github_login".into(),
                    DbValue::from_option_string(github_login),
                ),
            ]);
            // 仅当流程处于预期 checking 状态时更新 1 行；更新 0 行说明流程已过期或被篡改。
            match tx.execute(&sql.callback_finish, binds)? {
                0 => Ok((Outcome::Invalid, false)),
                1 => Ok((Outcome::Recorded, true)),
                _ => Err(DbError::SchemaNotReady),
            }
        }
        Operation::Complete {
            flow_id,
            flow_key_hash,
            session,
        } => complete(tx, flow_id, flow_key_hash, session),
        Operation::Remove(session) => remove(tx, session),
        _ => Err(DbError::SchemaNotReady),
    }
}

/// 持久化新建的 GitHub OAuth 流程记录并写入契约指定的有效期。
fn begin(
    tx: &impl Transaction,
    flow: Flow,
    claims: Option<&TokenClaims>,
) -> Result<(Outcome, bool), DbError> {
    let mut binds = flow_binds(flow.id, claims);
    binds.extend([
        string("state_hash", flow.state_hash),
        string("flow_key_hash", flow.flow_key_hash),
        string("pkce_verifier", flow.pkce_verifier),
        ("ttl_seconds".into(), DbValue::I64(spec().ttl_seconds)),
    ]);
    write_one(tx, &spec().sql.begin, binds)?;
    Ok((Outcome::Begun, true))
}

/// 消费已回调的 OAuth 流程：未回调时保持 `Pending` 不提交；进入终态则一次性消费并按用途执行登录反查或账号绑定。
fn complete(
    tx: &impl Transaction,
    flow_id: String,
    flow_key_hash: String,
    claims: Option<TokenClaims>,
) -> Result<(Outcome, bool), DbError> {
    if let Some(claims) = &claims {
        // 绑定完成阶段必须复核账号处于激活态且发起会话尚未注销。
        if tx
            .query(active_owner_sql(), user_bind(claims.user_id))?
            .is_empty()
            || !active_session(tx, claims)?
        {
            return Ok((Outcome::Invalid, false));
        }
    }
    let sql = &spec().sql;
    let mut binds = flow_binds(flow_id.clone(), claims.as_ref());
    binds.extend([string("flow_key_hash", flow_key_hash)]);
    let rows = tx.query(&sql.complete_lock, binds)?;
    let Some(row) = rows.first() else {
        return Ok((Outcome::Invalid, false));
    };
    let status = text(row, "STATUS")?;
    // 浏览器回调尚未落地或仍在向 GitHub 核验时，释放锁并返回 Pending 供客户端继续轮询。
    if matches!(status, "pending" | "checking") {
        return Ok((Outcome::Pending, false));
    }
    // 终态流程立即标记为已消费，防止同一流程被重复消费或并发重放。
    write_one(
        tx,
        &sql.complete_consume,
        BindMap::from([string("flow_id", flow_id)]),
    )?;
    if status != "verified" {
        // 即使上游核验失败也提交消费标记，使失败流程立即终结不可再次轮询。
        return Ok((Outcome::Invalid, true));
    }
    let identity = Identity {
        id: text(row, "GITHUB_USER_ID")?.into(),
        login: text(row, "GITHUB_LOGIN")?.into(),
    };
    let result = match claims {
        Some(claims) => bind_identity(tx, claims.user_id, identity)?,
        None => login_user(tx, &identity.id)?,
    };
    Ok((result, true))
}

/// 根据已验证的 `github_user_id` 查询已绑定的本地用户 ID。
fn login_user(tx: &impl Transaction, id: &str) -> Result<Outcome, DbError> {
    let rows = tx.query(
        &spec().sql.link_for_github,
        BindMap::from([string("github_user_id", id)]),
    )?;
    let Some(row) = rows.first() else {
        return Ok(Outcome::Invalid);
    };
    row.get("USER_ID")
        .and_then(DbValue::as_i64)
        .and_then(|id| u64::try_from(id).ok())
        .filter(|id| *id > 0)
        .map(Outcome::Login)
        .ok_or(DbError::SchemaNotReady)
}

/// 将验证通过的 GitHub 身份绑定到指定用户，支持同号幂等返回并将唯一键冲突映射为 `Outcome::Conflict`。
fn bind_identity(tx: &impl Transaction, user: u64, identity: Identity) -> Result<Outcome, DbError> {
    let sql = &spec().sql;
    let mut binds = user_bind(user);
    let existing = tx.query(&sql.link_for_user, binds.clone())?;
    if let Some(row) = existing.first() {
        let existing = link(row)?;
        // 同一 GitHub ID 重复绑定视作幂等成功；已绑定不同 GitHub 账号则报冲突。
        return Ok(if existing.github_user_id == identity.id {
            Outcome::Linked(existing)
        } else {
            Outcome::Conflict
        });
    }
    binds.extend([
        string("github_user_id", identity.id),
        string("github_login", identity.login),
    ]);
    if let Err(error) = write_one(tx, &sql.link_create, binds) {
        // 捕获 Oracle ORA-00001 唯一约束冲突（如该 GitHub 账号已被其他用户抢先绑定）。
        return if matches!(&error, DbError::Oracle(err) if err.db_error().is_some_and(|detail| detail.code() == 1))
        {
            Ok(Outcome::Conflict)
        } else {
            Err(error)
        };
    }
    let rows = tx.query(&sql.link_for_user, user_bind(user))?;
    Ok(Outcome::Linked(link(
        rows.first().ok_or(DbError::SchemaNotReady)?,
    )?))
}

/// 在事务内解除用户的 GitHub 绑定，强制校验会话活跃且至少保留密码或 Passkey 之一。
fn remove(tx: &impl Transaction, session: TokenClaims) -> Result<(Outcome, bool), DbError> {
    let sql = &spec().sql;
    let user = user_bind(session.user_id);
    // 锁定并确认账号处于活跃态，串行化其他登录方式的并发变更。
    let owners = tx.query(active_owner_sql(), user.clone())?;
    let Some(owner) = owners.first() else {
        return Ok((Outcome::Invalid, false));
    };
    if !active_session(tx, &session)? {
        return Ok((Outcome::Invalid, false));
    }
    if tx.query(&sql.link_for_user, user.clone())?.is_empty() {
        return Ok((Outcome::Missing, false));
    }
    // 账号安全不变量：不允许解绑后没有任何可用主登录方式。
    if !has_password(owner) && !has_passkey(tx, session.user_id)? {
        return Ok((Outcome::Conflict, false));
    }
    write_one(tx, &sql.link_remove, user)?;
    Ok((Outcome::Removed, true))
}

/// 检查用户是否至少注册了一个 Passkey；若 Passkey 表尚未迁移，则降级视为无 Passkey。
fn has_passkey(tx: &impl Transaction, user: u64) -> Result<bool, DbError> {
    match tx.query(&spec().sql.passkey_count, user_bind(user)) {
        Ok(rows) => rows
            .first()
            .and_then(|row| row.get("TOTAL"))
            .and_then(DbValue::as_i64)
            .filter(|total| *total >= 0)
            .map(|total| total > 0)
            .ok_or(DbError::SchemaNotReady),
        Err(error) if missing_table(&error) => Ok(false),
        Err(error) => Err(error),
    }
}

/// 供同域模块（如 Passkey 解绑/登录方式校验）检查用户是否已绑定 GitHub；表不存在时降级返回 `false`。
pub(in crate::auth) fn has_link(tx: &impl Transaction, user: u64) -> Result<bool, DbError> {
    match tx.query(&spec().sql.link_for_user, user_bind(user)) {
        Ok(rows) => Ok(!rows.is_empty()),
        Err(error) if missing_table(&error) => Ok(false),
        Err(error) => Err(error),
    }
}

/// 构造流程用途与归属绑定参数：带 `claims` 时标记为 `link` 并绑定用户/会话，否则标记为匿名 `login`。
fn flow_binds(id: String, claims: Option<&TokenClaims>) -> BindMap {
    let (purpose, owner_user_id, owner_session_id) = match claims {
        Some(claims) => (
            "link",
            DbValue::I64(claims.user_id as i64),
            DbValue::String(claims.session_id.clone()),
        ),
        None => ("login", DbValue::Null, DbValue::Null),
    };
    BindMap::from([
        string("flow_id", id),
        string("purpose", purpose),
        ("owner_user_id".into(), owner_user_id),
        ("owner_session_id".into(), owner_session_id),
    ])
}

/// 将数据库绑定记录行转换为对外序列化的 `Link` 结构，并规范化时间格式。
fn link(row: &DbRow) -> Result<Link, DbError> {
    Ok(Link {
        github_user_id: text(row, "GITHUB_USER_ID")?.into(),
        github_login: text(row, "GITHUB_LOGIN")?.into(),
        linked_at: profile_date(text(row, "LINKED_AT")?),
    })
}

/// 从 `DbRow` 提取必需字符串列，缺失或类型不匹配时返回 `DbError::SchemaNotReady`。
fn text<'a>(row: &'a DbRow, name: &str) -> Result<&'a str, DbError> {
    row.get(name)
        .and_then(DbValue::as_str)
        .ok_or(DbError::SchemaNotReady)
}

/// 构造字符串类型的命名绑定项。
fn string(key: &str, value: impl Into<String>) -> (String, DbValue) {
    (key.into(), DbValue::String(value.into()))
}

/// 构造单字段 `user_id` 绑定参数映射。
fn user_bind(user: u64) -> BindMap {
    BindMap::from([("user_id".into(), DbValue::I64(user as i64))])
}
