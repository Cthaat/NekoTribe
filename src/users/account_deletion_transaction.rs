// 账号注销数据库原子事务模块：在单一 Oracle 事务内完成用户帖子与评论软删除、
// 全部活跃会话吊销以及用户资料脱敏停用，借助原密码哈希与活跃状态条件实现乐观锁控制。
// 上游由仓储层 `delete_account_atomic` 调用，并通过 `Transaction` trait 解耦单元测试。

use crate::db::{
    oracle::{BindMap, DbError},
    tx::OracleTx,
    value::DbValue,
};
/// 软删除待注销用户发布的全部未删除帖子。
pub(crate) const POSTS:&str="UPDATE n_posts SET is_deleted = 1, updated_at = CURRENT_TIMESTAMP WHERE author_id = :user_id AND is_deleted = 0";
/// 软删除待注销用户发布的全部未删除评论。
pub(crate) const COMMENTS:&str="UPDATE n_comments SET is_deleted = 1, updated_at = CURRENT_TIMESTAMP WHERE user_id = :user_id AND is_deleted = 0";
/// 吊销待注销用户尚未撤销的全部认证会话。
pub(crate) const SESSIONS:&str="UPDATE n_auth_sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = :user_id AND revoked_at IS NULL";
/// 脱敏并禁用用户主记录；通过 `password_hash = :old_hash` 与活跃状态做乐观锁保护，
/// 防止密码校验后至事务提交前发生并发改密或重复注销。
pub(crate) const USER:&str="UPDATE n_users SET email = :email, username = :username, password_hash = :password_hash, display_name = '已注销用户', bio = NULL, location = NULL, website = NULL, phone = NULL, avatar_url = NULL, avatar_media_id = NULL, is_active = 0, status = 'disabled', updated_at = CURRENT_TIMESTAMP WHERE user_id = :user_id AND password_hash = :old_hash AND is_active = 1 AND status = 'active'";
/// 账号注销事务最小操作抽象，便于在无真实数据库环境下注入故障测试回滚边界。
trait Transaction {
    fn execute(&self, sql: &'static str, binds: BindMap) -> Result<u64, DbError>;
    fn commit(&self) -> Result<(), DbError>;
    fn rollback(&self) -> Result<(), DbError>;
}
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
/// 在给定事务上下文中编排账号注销流程。
///
/// 返回 `Ok(true)` 表示用户主记录恰好命中 1 行并成功提交；
/// 返回 `Ok(false)` 表示乐观锁未命中（账号已变更或已被停用），且所有前置软删除已回滚。
fn run(tx: &impl Transaction, user: u64, old_hash: &str, new_hash: &str) -> Result<bool, DbError> {
    let id = i64::try_from(user).map_err(|_| DbError::SchemaNotReady)?;
    let result = (|| {
        // 先清理关联帖子、评论与认证会话；若后续用户更新失败，这些变更会一并回滚
        for sql in [POSTS, COMMENTS, SESSIONS] {
            tx.execute(sql, BindMap::from([("user_id".into(), DbValue::I64(id))]))?;
        }
        // 使用基于 user_id 的唯一占位邮箱与用户名脱敏，避免与后续新注册用户发生唯一键冲突
        let count = tx.execute(
            USER,
            BindMap::from([
                ("user_id".into(), DbValue::I64(id)),
                (
                    "email".into(),
                    DbValue::String(format!("deleted_{id}@deleted.local")),
                ),
                ("username".into(), DbValue::String(format!("deleted_{id}"))),
                ("password_hash".into(), DbValue::String(new_hash.into())),
                ("old_hash".into(), DbValue::String(old_hash.into())),
            ]),
        )?;
        // 主键匹配超过 1 行属于严重 Schema 异常，强制终止并回滚
        if count > 1 {
            return Err(DbError::SchemaNotReady);
        }
        Ok(count == 1)
    })();
    // 严格事务边界：仅当用户记录恰好更新 1 行时才提交，其余所有分支（含提交失败）均回滚
    match result {
        Ok(true) => match tx.commit() {
            Ok(()) => Ok(true),
            Err(e) => {
                let _ = tx.rollback();
                Err(e)
            }
        },
        Ok(false) => {
            tx.rollback()?;
            Ok(false)
        }
        Err(e) => {
            tx.rollback()?;
            Err(e)
        }
    }
}
/// 使用给定的 Oracle 连接执行账号注销原子事务。
pub(crate) fn execute(
    connection: &oracle::Connection,
    user: u64,
    old_hash: &str,
    new_hash: &str,
) -> Result<bool, DbError> {
    run(&OracleTx::new(connection), user, old_hash, new_hash)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    /// 内存事务桩：按步骤号 `fault`（1..=4 为各条 SQL，5 为 commit）注入故障，
    /// 并通过 `zero` 模拟 `USER` 乐观锁更新影响 0 行。
    struct Tx {
        fault: usize,
        zero: bool,
        steps: RefCell<usize>,
        commits: RefCell<usize>,
        rollbacks: RefCell<usize>,
    }
    impl Transaction for Tx {
        fn execute(&self, sql: &'static str, b: BindMap) -> Result<u64, DbError> {
            let mut n = self.steps.borrow_mut();
            *n += 1;
            assert!(b.contains_key("user_id"));
            if *n == self.fault {
                return Err(DbError::SchemaNotReady);
            }
            if sql == USER {
                assert!(b.contains_key("old_hash"));
                assert!(b.contains_key("password_hash"));
            }
            Ok(if sql == USER && self.zero { 0 } else { 1 })
        }
        fn commit(&self) -> Result<(), DbError> {
            *self.commits.borrow_mut() += 1;
            if self.fault == 5 {
                Err(DbError::SchemaNotReady)
            } else {
                Ok(())
            }
        }
        fn rollback(&self) -> Result<(), DbError> {
            *self.rollbacks.borrow_mut() += 1;
            Ok(())
        }
    }
    /// 穷举无故障、各步骤执行失败、提交失败及乐观锁未命中组合，验证提交/回滚次数不变量。
    #[test]
    fn transaction_failure_and_changed_user_roll_back() {
        for fault in 0..=5 {
            for zero in [false, true] {
                let tx = Tx {
                    fault,
                    zero,
                    steps: RefCell::new(0),
                    commits: RefCell::new(0),
                    rollbacks: RefCell::new(0),
                };
                let result = run(&tx, 42, "old", "new");
                if fault == 0 && !zero {
                    assert_eq!(result.unwrap(), true);
                    assert_eq!(*tx.commits.borrow(), 1);
                    assert_eq!(*tx.rollbacks.borrow(), 0)
                } else {
                    assert!(result.is_err() || zero);
                    assert_eq!(*tx.rollbacks.borrow(), 1)
                }
            }
        }
    }
}
