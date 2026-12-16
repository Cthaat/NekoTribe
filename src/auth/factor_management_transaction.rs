// 双因素认证（2FA）配置的 Oracle 原子事务写入层。
// 上游由 `factor_management` 构造 `FactorMutation` 并经会话仓储调用 `execute`；
// 下游在单一事务内同步更新密钥表、恢复码表、受信任设备表与用户设置表。
// 关键不变量：所有状态跃迁均以旧密文三元组及 `enabled_at` 充当乐观锁条件，
// 任一步骤出现并发冲突、影响行数异常或提交失败时均整事务回滚，避免多表状态割裂。

use crate::{
    auth::factor_management::{FactorAction, FactorMutation, FactorOutcome},
    db::{
        oracle::{BindMap, DbError},
        tx::OracleTx,
        value::DbValue,
    },
};
/// Setup 阶段写入或覆盖未启用的密钥记录；若 `enabled_at IS NOT NULL` 则跳过更新（影响 0 行触发并发冲突）。
const SETUP:&str="MERGE INTO n_user_two_factor_secrets target USING (SELECT :user_id AS user_id FROM dual) src ON (target.user_id = src.user_id) WHEN MATCHED THEN UPDATE SET secret_encrypted = :secret_encrypted, secret_iv = :secret_iv, secret_auth_tag = :secret_auth_tag, confirmed_at = NULL, enabled_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE target.enabled_at IS NULL WHEN NOT MATCHED THEN INSERT (user_id, secret_encrypted, secret_iv, secret_auth_tag) VALUES (:user_id, :secret_encrypted, :secret_iv, :secret_auth_tag)";
/// Confirm 阶段按旧密文三元组与未启用条件执行 CAS，原子写入 `confirmed_at` 与 `enabled_at`。
const CONFIRM:&str="UPDATE n_user_two_factor_secrets SET confirmed_at = CURRENT_TIMESTAMP, enabled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE user_id = :user_id AND secret_encrypted = :old_encrypted AND secret_iv = :old_iv AND secret_auth_tag = :old_tag AND enabled_at IS NULL";
/// Disable 阶段按旧密文三元组与已启用条件执行 CAS，清空 `enabled_at` 关闭双因素认证。
const DISABLE:&str="UPDATE n_user_two_factor_secrets SET enabled_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE user_id = :user_id AND secret_encrypted = :old_encrypted AND secret_iv = :old_iv AND secret_auth_tag = :old_tag AND enabled_at IS NOT NULL";
/// 清空用户历史恢复码，确保重新初始化、启用新码或关闭 2FA 后旧恢复码全部失效。
const CLEAR_CODES: &str = "DELETE FROM n_user_two_factor_recovery_codes WHERE user_id = :user_id";
/// 清空用户的受信任设备记录，避免重置或关闭 2FA 后遗留免校验信任凭据。
const CLEAR_DEVICES: &str =
    "DELETE FROM n_user_two_factor_trusted_devices WHERE user_id = :user_id";
/// 同步用户设置表中的 `two_factor_enabled` 开关，不存在设置行时自动补插。
const SETTINGS:&str="MERGE INTO n_user_settings target USING (SELECT :user_id AS user_id FROM dual) src ON (target.user_id = src.user_id) WHEN MATCHED THEN UPDATE SET two_factor_enabled = :enabled, updated_at = CURRENT_TIMESTAMP WHEN NOT MATCHED THEN INSERT (user_id, two_factor_enabled) VALUES (:user_id, :enabled)";
/// 逐条写入 Confirm 阶段新签发的一次性恢复码哈希。
const RECOVERY:&str="INSERT INTO n_user_two_factor_recovery_codes (recovery_code_id, user_id, code_hash) VALUES (seq_2fa_recovery_code_id.NEXTVAL, :user_id, :code_hash)";
/// 2FA 写事务最小抽象，便于在单元测试中对每一步 SQL 精确注入失败或 0 行冲突以验证回滚。
trait Transaction {
    fn execute(&self, sql: &'static str, binds: BindMap) -> Result<u64, DbError>;
    fn commit(&self) -> Result<(), DbError>;
    fn rollback(&self) -> Result<(), DbError>;
}
// 生产环境适配器：直接委托给底层 Oracle 事务对象。
impl Transaction for OracleTx<'_> {
    fn execute(&self, sql: &'static str, binds: BindMap) -> Result<u64, DbError> {
        Ok(OracleTx::execute(self, sql, binds)?.rows_affected)
    }
    fn commit(&self) -> Result<(), DbError> {
        OracleTx::commit(self)
    }
    fn rollback(&self) -> Result<(), DbError> {
        OracleTx::rollback(self)
    }
}
/// 构造仅包含 `:user_id` 的 SQL 命名绑定表。
fn bind_user(user: i64) -> BindMap {
    BindMap::from([("user_id".into(), DbValue::I64(user))])
}
/// 在单一事务内执行 2FA 状态变更并统一处理提交与回滚。
fn run(tx: &impl Transaction, user: u64, m: &FactorMutation) -> Result<FactorOutcome, DbError> {
    let user = i64::try_from(user).map_err(|_| DbError::SchemaNotReady)?;
    // 不变量校验：Confirm 阶段必须提供完整的 10 条恢复码哈希，否则拒绝进入写入流程。
    if m.action == FactorAction::Confirm && m.recovery_hashes.len() != 10 {
        return Err(DbError::SchemaNotReady);
    }
    // 使用内联闭包集中收口所有步骤的返回值，确保外层统一执行 commit 或 rollback。
    let result = (|| {
        let mut binds = bind_user(user);
        // 步骤 1：根据操作类型执行密钥表的条件 MERGE 或带旧密文三元组的 CAS 更新。
        let sql = if m.action == FactorAction::Setup {
            let s = m.new_secret.as_ref().ok_or(DbError::SchemaNotReady)?;
            binds.extend([
                (
                    "secret_encrypted".into(),
                    DbValue::String(s.encrypted.clone()),
                ),
                ("secret_iv".into(), DbValue::String(s.iv.clone())),
                ("secret_auth_tag".into(), DbValue::String(s.tag.clone())),
            ]);
            SETUP
        } else {
            binds.extend([
                (
                    "old_encrypted".into(),
                    DbValue::String(m.expected.encrypted.clone()),
                ),
                ("old_iv".into(), DbValue::String(m.expected.iv.clone())),
                ("old_tag".into(), DbValue::String(m.expected.tag.clone())),
            ]);
            if m.action == FactorAction::Confirm {
                CONFIRM
            } else {
                DISABLE
            }
        };
        let changed = tx.execute(sql, binds)?;
        if changed == 0 {
            return Ok(FactorOutcome::Changed);
        };
        if changed != 1 {
            return Err(DbError::SchemaNotReady);
        }
        // 步骤 2：若关闭操作通过恢复码验证，先以 `used_at IS NULL` 原子核销该恢复码，防并发重放。
        if let Some(id) = m.recovery_id {
            let id = i64::try_from(id).map_err(|_| DbError::SchemaNotReady)?;
            let mut binds = bind_user(user);
            binds.insert("recovery_code_id".into(), DbValue::I64(id));
            let count = tx.execute("UPDATE n_user_two_factor_recovery_codes SET used_at=CURRENT_TIMESTAMP WHERE recovery_code_id=:recovery_code_id AND user_id=:user_id AND used_at IS NULL", binds)?;
            if count == 0 {
                return Ok(FactorOutcome::RecoveryUsed);
            };
            if count != 1 {
                return Err(DbError::SchemaNotReady);
            }
        }
        // 步骤 3：清空旧恢复码；Confirm 写入新恢复码集合，Setup/Disable 同步吊销所有受信任设备。
        tx.execute(CLEAR_CODES, bind_user(user))?;
        if m.action == FactorAction::Confirm {
            for hash in &m.recovery_hashes {
                let mut b = bind_user(user);
                b.insert("code_hash".into(), DbValue::String(hash.clone()));
                if tx.execute(RECOVERY, b)? != 1 {
                    return Err(DbError::SchemaNotReady);
                }
            }
        } else {
            tx.execute(CLEAR_DEVICES, bind_user(user))?;
        }
        // 步骤 4：同步 `n_user_settings.two_factor_enabled`；Disable 允许设置行尚不存在，不强制影响 1 行。
        let mut b = bind_user(user);
        let sql = if m.action == FactorAction::Disable {
            "UPDATE n_user_settings SET two_factor_enabled = 0, updated_at = CURRENT_TIMESTAMP WHERE user_id = :user_id"
        } else {
            b.insert(
                "enabled".into(),
                DbValue::I64(i64::from(m.action == FactorAction::Confirm)),
            );
            SETTINGS
        };
        let count = tx.execute(sql, b)?;
        if m.action != FactorAction::Disable && count != 1 {
            return Err(DbError::SchemaNotReady);
        }
        Ok(FactorOutcome::Applied)
    })();
    // 事务终态收口：仅 Applied 允许提交（提交异常时兜底回滚），冲突和错误分支全部显式回滚。
    match result {
        Ok(FactorOutcome::Applied) => match tx.commit() {
            Ok(()) => Ok(FactorOutcome::Applied),
            Err(e) => {
                let _ = tx.rollback();
                Err(e)
            }
        },
        Ok(outcome) => {
            tx.rollback()?;
            Ok(outcome)
        }
        Err(e) => {
            tx.rollback()?;
            Err(e)
        }
    }
}
/// 对外暴露的 Oracle 事务入口，供会话仓储在阻塞连接池中执行 2FA 写入。
pub(crate) fn execute(
    connection: &oracle::Connection,
    user: u64,
    m: &FactorMutation,
) -> Result<FactorOutcome, DbError> {
    run(&OracleTx::new(connection), user, m)
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::login::EncryptedSecret;
    use std::cell::Cell;
    /// 模拟事务桩：按执行步数注入故障（`fail`）或 0 行更新（`zero`），统计提交与回滚次数。
    struct Tx {
        step: Cell<usize>,
        fail: usize,
        zero: usize,
        commits: Cell<usize>,
        rollbacks: Cell<usize>,
    }
    impl Transaction for Tx {
        fn execute(&self, _: &'static str, _: BindMap) -> Result<u64, DbError> {
            let n = self.step.get() + 1;
            self.step.set(n);
            if n == self.fail {
                return Err(DbError::SchemaNotReady);
            }
            Ok(u64::from(n != self.zero))
        }
        fn commit(&self) -> Result<(), DbError> {
            self.commits.set(self.commits.get() + 1);
            // 约定 fail=99 用于模拟事务提交阶段本身失败的场景。
            if self.fail == 99 {
                Err(DbError::SchemaNotReady)
            } else {
                Ok(())
            }
        }
        fn rollback(&self) -> Result<(), DbError> {
            self.rollbacks.set(self.rollbacks.get() + 1);
            Ok(())
        }
    }
    /// 构造测试用虚拟加密密钥样本。
    fn secret() -> EncryptedSecret {
        EncryptedSecret {
            encrypted: "cipher".into(),
            iv: "iv".into(),
            tag: "tag".into(),
            enabled: false,
        }
    }
    /// 遍历 Setup/Confirm/Disable 的每一步执行失败、提交失败及 CAS 冲突，验证均能完整回滚。
    #[test]
    fn all_factor_writes_and_conflicts_rollback() {
        for (action, last) in [
            (FactorAction::Setup, 4),
            (FactorAction::Confirm, 13),
            (FactorAction::Disable, 5),
        ] {
            let m = FactorMutation {
                action,
                expected: secret(),
                new_secret: Some(secret()),
                recovery_hashes: vec!["hash".into(); 10],
                recovery_id: if action == FactorAction::Disable {
                    Some(1)
                } else {
                    None
                },
            };
            for fail in (0..=last).chain([99]) {
                let tx = Tx {
                    step: Cell::new(0),
                    fail,
                    zero: 0,
                    commits: Cell::new(0),
                    rollbacks: Cell::new(0),
                };
                let result = run(&tx, 42, &m);
                if fail == 0 {
                    assert!(matches!(result, Ok(FactorOutcome::Applied)));
                    assert_eq!(tx.commits.get(), 1);
                    assert_eq!(tx.rollbacks.get(), 0)
                } else {
                    assert!(result.is_err());
                    assert_eq!(tx.rollbacks.get(), 1);
                }
            }
            for zero in [
                1,
                if action == FactorAction::Disable {
                    2
                } else {
                    1
                },
            ] {
                let tx = Tx {
                    step: Cell::new(0),
                    fail: 0,
                    zero,
                    commits: Cell::new(0),
                    rollbacks: Cell::new(0),
                };
                assert!(matches!(
                    run(&tx, 42, &m),
                    Ok(FactorOutcome::Changed | FactorOutcome::RecoveryUsed)
                ));
                assert_eq!(tx.commits.get(), 0);
                assert_eq!(tx.rollbacks.get(), 1);
            }
        }
    }
}
