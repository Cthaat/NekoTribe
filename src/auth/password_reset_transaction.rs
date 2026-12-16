// 密码重置原子事务模块。
// 核心职责：在单条 Oracle 事务内将“CAS 消费 OTP -> 更新密码哈希 -> 吊销旧会话 ->
// 清理未完成认证挑战 -> 清除受信任设备”封装为全成或全败的原子单元。
// 关键不变量：任一步骤影响行数偏离预期、执行出错或提交失败均触发回滚，防止并发重放 OTP
// 或出现密码已改但旧会话/设备未失效的安全撕裂状态。
use crate::{
    auth::session_repository::{
        RESET_CHALLENGES_SQL, RESET_CLAIM_SQL, RESET_DEVICES_SQL, RESET_PASSWORD_SQL,
        RESET_REVOKE_SQL,
    },
    db::{
        oracle::{BindMap, DbError},
        tx::OracleTx,
        value::DbValue,
    },
};

/// 密码重置事务成功提交。
pub(crate) const RESET_COMMITTED: u64 = 0;
/// OTP 在最终消费阶段已过期、被篡改或被并发请求抢先消费。
pub(crate) const RESET_EXPIRED: u64 = 1;
/// 目标邮箱对应的用户记录不存在。
pub(crate) const RESET_USER_MISSING: u64 = 2;

/// 密码重置事务抽象，用于隔离真实 `OracleTx` 与单元测试中的模拟事务。
trait ResetTransaction {
    fn execute(&self, sql: &'static str, binds: BindMap) -> Result<u64, DbError>;
    fn commit(&self) -> Result<(), DbError>;
    fn rollback(&self) -> Result<(), DbError>;
}
impl ResetTransaction for OracleTx<'_> {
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

/// 在给定事务上依次执行 OTP 抢占消费、密码更新及安全会话/挑战/设备清理，并根据结果统一提交或回滚。
fn run<T: ResetTransaction>(
    tx: &T,
    email: &str,
    id: &str,
    otp_hash: &str,
    new_hash: &str,
) -> Result<u64, DbError> {
    let result = (|| {
        // 第 1 步：以原始 code_hash 作为 CAS 条件消费 OTP，防并发重放与竞态。
        let claimed = tx.execute(
            RESET_CLAIM_SQL,
            BindMap::from([
                ("account".into(), DbValue::String(email.into())),
                ("verification_id".into(), DbValue::String(id.into())),
                ("code_hash".into(), DbValue::String(otp_hash.into())),
            ]),
        )?;
        if claimed == 0 {
            return Ok(RESET_EXPIRED);
        }
        // 正常唯一约束下不可能命中多行；若出现 >1 说明数据或约束异常，中止并回滚。
        if claimed != 1 {
            return Err(DbError::SchemaNotReady);
        }
        // 第 2 步：更新目标邮箱对应的用户密码哈希。
        let updated = tx.execute(
            RESET_PASSWORD_SQL,
            BindMap::from([
                ("password_hash".into(), DbValue::String(new_hash.into())),
                ("email".into(), DbValue::String(email.into())),
            ]),
        )?;
        if updated == 0 {
            return Ok(RESET_USER_MISSING);
        }
        if updated != 1 {
            return Err(DbError::SchemaNotReady);
        }
        // 第 3~5 步：同步吊销该账号所有既有登录会话、进行中的认证挑战及受信任设备。
        for statement in [RESET_REVOKE_SQL, RESET_CHALLENGES_SQL, RESET_DEVICES_SQL] {
            tx.execute(
                statement,
                BindMap::from([("email".into(), DbValue::String(email.into()))]),
            )?;
        }
        Ok(RESET_COMMITTED)
    })();
    // 仅全部步骤成功时提交事务；提交失败仍需补做回滚，业务提前退出或出错也一律回滚。
    match result {
        Ok(RESET_COMMITTED) => match tx.commit() {
            Ok(()) => Ok(RESET_COMMITTED),
            Err(error) => {
                let _ = tx.rollback();
                Err(error)
            }
        },
        Ok(outcome) => {
            tx.rollback()?;
            Ok(outcome)
        }
        Err(error) => {
            tx.rollback()?;
            Err(error)
        }
    }
}

/// 仓储层调用入口：基于给定的 Oracle 连接开启事务并执行原子密码重置。
pub(crate) fn execute(
    connection: &oracle::Connection,
    email: &str,
    id: &str,
    otp_hash: &str,
    new_hash: &str,
) -> Result<u64, DbError> {
    run(&OracleTx::new(connection), email, id, otp_hash, new_hash)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    // 记录 SQL 调用顺序、绑定参数与提交/回滚轨迹的假事务实现。
    struct Fake {
        calls: Mutex<Vec<(&'static str, BindMap)>>,
        events: Mutex<Vec<&'static str>>,
        counts: [u64; 5],
        fail_at: usize,
        fail_commit: bool,
    }
    impl ResetTransaction for Fake {
        fn execute(&self, sql: &'static str, binds: BindMap) -> Result<u64, DbError> {
            let mut calls = self.calls.lock().unwrap();
            calls.push((sql, binds));
            if calls.len() == self.fail_at {
                return Err(DbError::SchemaNotReady);
            }
            Ok(self.counts[calls.len() - 1])
        }
        fn commit(&self) -> Result<(), DbError> {
            self.events.lock().unwrap().push("commit");
            if self.fail_commit {
                Err(DbError::SchemaNotReady)
            } else {
                Ok(())
            }
        }
        fn rollback(&self) -> Result<(), DbError> {
            self.events.lock().unwrap().push("rollback");
            Ok(())
        }
    }
    // 覆盖正常提交、OTP 失效、用户缺失、异常多行影响及每一步 SQL 报错均严格回滚的场景，同时验证参数绑定防 SQL 注入。
    #[test]
    fn claims_and_updates_or_rolls_back_as_one_unit() {
        for (counts, fail_at, expected, event, calls) in [
            ([1, 1, 2, 1, 1], 0, Some(0), "commit", 5),
            ([0, 1, 2, 1, 1], 0, Some(1), "rollback", 1),
            ([1, 0, 2, 1, 1], 0, Some(2), "rollback", 2),
            ([2, 1, 2, 1, 1], 0, None, "rollback", 1),
            ([1, 2, 2, 1, 1], 0, None, "rollback", 2),
            ([1, 1, 2, 1, 1], 1, None, "rollback", 1),
            ([1, 1, 2, 1, 1], 2, None, "rollback", 2),
            ([1, 1, 2, 1, 1], 3, None, "rollback", 3),
            ([1, 1, 2, 1, 1], 4, None, "rollback", 4),
            ([1, 1, 2, 1, 1], 5, None, "rollback", 5),
        ] {
            let fake = Fake {
                calls: Mutex::new(Vec::new()),
                events: Mutex::new(Vec::new()),
                counts,
                fail_at,
                fail_commit: false,
            };
            let result = run(&fake, "fake';--", "otp_fixture", "otp-hash", "new-hash");
            assert_eq!(result.ok(), expected);
            assert_eq!(*fake.events.lock().unwrap(), vec![event]);
            let actual = fake.calls.lock().unwrap();
            assert_eq!(actual.len(), calls);
            assert!(!actual[0].0.contains("fake';--"));
            assert!(actual[0]
                .0
                .contains("verification_code_hash = '!consumed!'"));
            assert!(actual[0].0.contains("verification_code_hash = :code_hash"));
            assert_eq!(actual[0].1["account"], DbValue::String("fake';--".into()));
            assert_eq!(
                actual[0].1["verification_id"],
                DbValue::String("otp_fixture".into())
            );
            assert_eq!(actual[0].1["code_hash"], DbValue::String("otp-hash".into()));
            if actual.len() > 1 {
                assert_eq!(actual[1].1["email"], DbValue::String("fake';--".into()));
                assert_eq!(
                    actual[1].1["password_hash"],
                    DbValue::String("new-hash".into())
                );
            }
            for ((statement, binds), expected) in actual.iter().skip(2).zip([
                RESET_REVOKE_SQL,
                RESET_CHALLENGES_SQL,
                RESET_DEVICES_SQL,
            ]) {
                assert_eq!(*statement, expected);
                assert_eq!(binds["email"], DbValue::String("fake';--".into()));
            }
        }
    }

    // 验证 commit 阶段失败时不会误报成功，且会补发 rollback 清理未决事务状态。
    #[test]
    fn commit_failure_is_not_reported_as_success() {
        let fake = Fake {
            calls: Mutex::new(Vec::new()),
            events: Mutex::new(Vec::new()),
            counts: [1, 1, 2, 1, 1],
            fail_at: 0,
            fail_commit: true,
        };
        assert!(run(
            &fake,
            "fake@example.test",
            "otp_fixture",
            "otp-hash",
            "new-hash"
        )
        .is_err());
        assert_eq!(*fake.events.lock().unwrap(), vec!["commit", "rollback"]);
    }
}
