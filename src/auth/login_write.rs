// 文件职责：在单条 Oracle 事务内执行带账号级行锁的登录状态写入（签发会话或写入 2FA 挑战）。
// 核心流程：锁定 n_users 行 -> 复核账号激活态与已校验 password_hash 未变更 -> 可选锁定并复核 2FA 密钥密文一致 -> 采集设备与上次 IP 历史快照 -> 执行前置条件语句与主写语句 -> 提交或统一回滚。
// 上下游交互：由 session_repository 在登录及 2FA 挑战落库时调用；返回的 LoginHistory 交由 login.rs 判定是否发送新设备/异地安全提醒。
// 关键不变量：用户级 FOR UPDATE 锁将改密、2FA 变更与会话签发严格串行化，防止并发撤销凭证后仍签发陈旧会话。
use crate::auth::login::{EncryptedSecret, LoginHistory};
use crate::db::{
    oracle::{BindMap, DbError},
    tx::OracleTx,
};

/// 锁定目标用户行，与并发改密、封禁及多端登录签发建立串行化屏障。
const LOCK_USER: &str = "SELECT user_id FROM n_users WHERE user_id = :user_id FOR UPDATE";
/// 在持锁状态下复核账号仍激活并取出当前密码哈希用于一致性比对。
const CURRENT_HASH: &str =
    "SELECT password_hash FROM n_users WHERE user_id = :user_id AND is_active = 1 AND status = 'active'";
/// 锁定用户 2FA 密钥行，防止 2FA 挑战消费期间密钥被关闭或轮换。
const LOCK_FACTOR: &str = "SELECT user_id FROM n_user_two_factor_secrets WHERE user_id = :user_id FOR UPDATE";
/// 校验当前启用的 2FA 密钥密文、IV 与认证标签与验证阶段完全一致。
const CURRENT_FACTOR: &str = "SELECT user_id FROM n_user_two_factor_secrets
WHERE user_id=:user_id AND enabled_at IS NOT NULL
AND secret_encrypted=:old_encrypted AND secret_iv=:old_iv AND secret_auth_tag=:old_tag";

/// 执行带凭据版本复核的原子登录写入；若凭据已变更或任一前置语句影响 0 行则返回 `Ok(None)` 并回滚。
pub(crate) fn execute(
    connection: &oracle::Connection,
    user: u64,
    verified_hash: &str,
    write: (&'static str, BindMap),
    expected_factor: Option<EncryptedSecret>,
    prerequisites: Vec<(&'static str, BindMap)>,
    fingerprint: Option<String>,
) -> Result<Option<LoginHistory>, DbError> {
    let (statement, binds) = write;
    // 拒绝空密码哈希快照，避免缺失主凭据基线时绕过一致性校验。
    if verified_hash.is_empty() {
        return Ok(None);
    }
    let user = i64::try_from(user).map_err(|_| DbError::SchemaNotReady)?;
    let tx = OracleTx::new(connection);
    let result = (|| {
        let user_bind: [(&str, &dyn oracle::sql_type::ToSql); 1] = [("user_id", &user)];
        // 第一步：获取账号级排他锁；用户不存在则中止写入。
        if connection
            .query_named(LOCK_USER, &user_bind)?
            .next()
            .transpose()?
            .is_none()
        {
            return Ok(None);
        }
        // 第二步：复核账号激活态与 password_hash 与校验阶段一致，阻断并发改密/封禁后的陈旧登录。
        let mut current = connection.query_named(CURRENT_HASH, &user_bind)?;
        let hash = current
            .next()
            .transpose()?
            .map(|row| row.get::<_, Option<String>>(0))
            .transpose()?
            .flatten();
        if hash.as_deref() != Some(verified_hash) {
            return Ok(None);
        }
        drop(current);
        // 第三步：若处于 2FA 挑战收尾，锁定并核对已启用 2FA 密钥未被重置或停用。
        if let Some(factor) = expected_factor {
            if connection.query_named(LOCK_FACTOR, &user_bind)?.next().transpose()?.is_none() {
                return Ok(None);
            }
            let factor_binds: [(&str, &dyn oracle::sql_type::ToSql); 4] = [
                ("user_id", &user), ("old_encrypted", &factor.encrypted),
                ("old_iv", &factor.iv), ("old_tag", &factor.tag),
            ];
            if connection.query_named(CURRENT_FACTOR, &factor_binds)?.next().transpose()?.is_none() {
                return Ok(None);
            }
        }
        // 在用户锁保护下采集“已知设备”与“上次登录 IP”快照，保证与并发会话签发顺序一致。
        // The per-account lock orders this snapshot with all session issuers.
        let history = if let Some(fingerprint) = fingerprint {
            let row = connection.query_row_as_named::<(u8, Option<String>)>(
                "SELECT CASE WHEN EXISTS (SELECT 1 FROM n_auth_sessions WHERE user_id=:user_id
                 AND device_fingerprint=:fingerprint) THEN 1 ELSE 0 END,
                 (SELECT ip_address FROM n_auth_sessions WHERE user_id=:user_id
                 ORDER BY created_at DESC,session_id ASC FETCH FIRST 1 ROW ONLY) FROM dual",
                &[("user_id", &user), ("fingerprint", &fingerprint)],
            )?;
            LoginHistory {
                known_device: row.0 != 0,
                previous_ip: row.1,
            }
        } else {
            LoginHistory::default()
        };
        // 第四步：依次执行前置写语句（如消耗 2FA 挑战、标记恢复码已用或核销受信设备），0 行说明已被并发消耗。
        for (statement, binds) in prerequisites {
            match tx.execute(statement, binds)?.rows_affected {
                0 => return Ok(None),
                1 => {}
                _ => return Err(DbError::SchemaNotReady),
            }
        }
        // 第五步：执行主写入（插入会话或挑战），必须精确影响 1 行后才提交事务。
        let count = tx.execute(statement, binds)?.rows_affected;
        if count != 1 {
            return Err(DbError::SchemaNotReady);
        }
        tx.commit()?;
        Ok(Some(history))
    })();
    // 除明确成功提交分支外，其余任何提前返回或错误均执行显式回滚。
    if !matches!(result, Ok(Some(_))) {
        tx.rollback()?;
    }
    result
}
