// 负责到期临时封禁的自动解封逻辑，支持按需单用户恢复（restore）与后台周期性巡检（run_sweep）。
// 核心不变量：仅当用户处于 suspended 且 is_active = 0、存在已到期活跃封禁、且无未生效/永久/未到期封禁时，
// 才在同一事务中恢复账号活跃状态并将对应封禁记录标记为 expired；巡检路径使用 SKIP LOCKED 避免与人工处置互相阻塞。
use crate::{
    auth::session_repository::row_number,
    db::{
        oracle::{BindMap, DbError},
        pool::OraclePool,
        tx::OracleTx,
        value::DbValue,
    },
    direct_history::query,
};
use serde::Deserialize;
use std::{
    collections::HashMap,
    sync::OnceLock,
    time::{Duration, Instant},
};

/// 封禁到期恢复模块的契约配置，映射 `contracts/requirements/moderation-ban-expiry.json`。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Contract {
    /// 命名 SQL 集合：包含 `lock`、`restore`、`expire` 与 `candidates`。
    sql: HashMap<String, String>,
    /// 后台定时巡检的间隔秒数。
    interval_seconds: u64,
}

/// 懒加载并缓存编译期嵌入的封禁到期恢复契约。
fn contract() -> &'static Contract {
    static CONTRACT: OnceLock<Contract> = OnceLock::new();
    CONTRACT.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/moderation-ban-expiry.json"
        ))
        .expect("valid moderation ban-expiry contract")
    })
}

/// 按需尝试恢复单个用户的到期封禁（阻塞等待账号行 `FOR UPDATE` 锁）。
/// 若账号本次从封禁态成功恢复为活跃态则返回 `Ok(true)`，否则返回 `Ok(false)`。
pub(crate) fn restore(connection: &oracle::Connection, user: i64) -> Result<bool, DbError> {
    restore_with_lock(connection, user, &contract().sql["lock"])
}

/// 在显式事务内按指定锁语句锁定目标用户行并原子执行账号恢复与封禁过期更新。
fn restore_with_lock(
    connection: &oracle::Connection,
    user: i64,
    lock: &str,
) -> Result<bool, DbError> {
    let tx = OracleTx::new(connection);
    let sql = &contract().sql;
    let key = || BindMap::from([("user_id".into(), DbValue::I64(user))]);
    let result = (|| {
        // 先锁定目标账号行，再执行带完整到期条件的恢复更新；两步均命中才视为本次实际解封
        let changed = !query(connection, lock, key())?.is_empty()
            && tx.execute(&sql["restore"], key())?.rows_affected == 1;
        // 账号恢复后必须同步将已到期的活跃封禁置为 expired，若未命中任何封禁行说明数据状态异常需回滚
        if changed && tx.execute(&sql["expire"], key())?.rows_affected == 0
        {
            return Err(DbError::SchemaNotReady);
        }
        tx.commit()?;
        Ok(changed)
    })();
    if result.is_err() {
        tx.rollback()?;
    }
    result
}

/// 启动后台常驻巡检协程，按契约周期批量扫描并恢复已到期的临时封禁用户。
pub(crate) async fn run_sweep(pool: OraclePool) {
    let period = Duration::from_secs(contract().interval_seconds);
    // 延后一个完整周期再执行首次巡检，并跳过错过的 tick 以防数据库抖动时任务堆积
    let mut ticks = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
    ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        ticks.tick().await;
        let batch = pool
            .run_blocking(|connection| {
                let mut restored = Vec::new();
                let result = sweep(connection, &mut restored);
                Ok((restored, result))
            })
            .await;
        // 仅在事务成功提交后向已恢复用户广播资料变更事件，通知客户端刷新封禁状态
        let result = batch.and_then(|(restored, result)| {
            for user in restored {
                crate::unread_events::profile_changed(user);
            }
            result
        });
        if result.is_err() {
            tracing::warn!("moderation ban expiry sweep incomplete");
        }
    }
}

/// 执行单轮到期封禁扫描，逐一使用 `SKIP LOCKED` 尝试恢复候选用户并收集成功恢复的 ID。
fn sweep(connection: &oracle::Connection, restored: &mut Vec<u64>) -> Result<(), DbError> {
    // 为单次 SQL 调用设 5 秒超时、整轮巡检设 25 秒总截止时间，避免长时占用连接池
    connection.set_call_timeout(Some(Duration::from_secs(5)))?;
    let deadline = Instant::now() + Duration::from_secs(25);
    let sql = &contract().sql;
    // 候选查询单次最多拉取 100 名已满足全部到期条件的封禁用户
    let users = query(connection, &sql["candidates"], BindMap::new())?;
    // 追加 SKIP LOCKED 以跳过正被人工审核或按需登录路径持锁的用户行，待下一轮再处理
    let lock = format!("{} SKIP LOCKED", sql["lock"]);
    for row in users {
        if Instant::now() >= deadline {
            break;
        }
        let user = row_number(&row, "USER_ID");
        if restore_with_lock(connection, user, &lock)? {
            restored.push(u64::try_from(user).map_err(|_| DbError::SchemaNotReady)?);
        }
    }
    Ok(())
}
