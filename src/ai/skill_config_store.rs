//! Uncached shared Skill configuration; caller must authenticate before use.
// 共享 AI Skill 启用配置的无缓存数据库存储与运维发布模块：
// 运行时直接查询 Oracle 单例配置表 `n_ai_skill_config`（支持无锁读与非阻塞 `FOR UPDATE NOWAIT` 锁读），
// 同时向受信任运维命令提供离线预检（plan）、线上状态查询（status）及乐观代次 CAS 发布（publish）。
use crate::{
    ai::skill_selection::Registry,
    db::{
        oracle::{self as db_oracle, bind_refs, bind_values, BindMap, DbError},
        row::{oracle_row_to_db_row, DbRow},
        tx::OracleTx,
        value::DbValue,
    },
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::OnceLock;

/// 反序列化自 `ai-skill-config-write.json` 的技能发布契约（代次上限与受控 SQL）。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WriteContract {
    max_generation: i64,
    queries: WriteQueries,
}

/// 技能配置发布使用的插入与条件更新 SQL 定义。
#[derive(Deserialize)]
struct WriteQueries {
    insert: String,
    update: String,
}

/// 懒加载并缓存技能发布契约单例。
fn write_contract() -> &'static WriteContract {
    static CONTRACT: OnceLock<WriteContract> = OnceLock::new();
    CONTRACT.get_or_init(|| {
        serde_json::from_str(include_str!(
            "../../contracts/requirements/ai-skill-config-write.json"
        ))
        .expect("valid skill publication contract")
    })
}

/// 技能配置读取统一错误（隐藏底层数据库与 schema 细节，防止泄漏内部状态）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Error {
    Unavailable,
}

/// 已校验的技能配置快照，包含单调递增的发布代次和已启用技能注册表。
pub struct Config {
    pub generation: i64,
    pub registry: Registry,
}

/// 技能配置只读数据源抽象，便于业务层解耦及单元测试注入假数据。
pub trait Reader {
    fn load(&self) -> Result<Vec<DbRow>, Error>;
}

/// 校验已认证 `actor` ID 合法后读取并解码技能配置；表为空或行格式非法时均返回 `Unavailable`。
pub fn load(reader: &impl Reader, actor: i64) -> Result<Config, Error> {
    if !(1..=9_007_199_254_740_991).contains(&actor) {
        return Err(Error::Unavailable);
    }
    decode_config(&reader.load()?)?.ok_or(Error::Unavailable)
}

/// 将单例配置表查询结果解码为 `Option<Config>`，空结果表示尚未初始化，超过 1 行视为数据异常。
pub(crate) fn decode_config(rows: &[DbRow]) -> Result<Option<Config>, Error> {
    if rows.is_empty() {
        return Ok(None);
    }
    if rows.len() != 1 {
        return Err(Error::Unavailable);
    }
    let row = &rows[0];
    // 校验代次为合法正整数且未超出发布契约上限
    let generation = row
        .get("GENERATION")
        .and_then(DbValue::as_str)
        .and_then(|v| v.parse::<i64>().ok())
        .filter(|v| (1..=write_contract().max_generation).contains(v))
        .ok_or(Error::Unavailable)?;
    // 限制 ENABLED_IDS JSON 字节长度上限，并经 Registry::new 验证全部 ID 均在已发布白名单内且无重复
    let raw = row
        .get("ENABLED_IDS")
        .and_then(DbValue::as_str)
        .filter(|v| v.len() <= 512)
        .ok_or(Error::Unavailable)?;
    let enabled: Vec<String> = serde_json::from_str(raw).map_err(|_| Error::Unavailable)?;
    let registry = Registry::new(&enabled).map_err(|_| Error::Unavailable)?;
    Ok(Some(Config {
        generation,
        registry,
    }))
}

/// 常规无锁 Oracle 技能配置读取器。
pub(crate) struct OracleReader<'a>(pub(crate) &'a oracle::Connection);
impl Reader for OracleReader<'_> {
    fn load(&self) -> Result<Vec<DbRow>, Error> {
        read_oracle(self.0, false)
    }
}

/// 带 `FOR UPDATE NOWAIT` 非阻塞行锁的 Oracle 读取器，用于事务内校验当前技能代次。
struct LockedOracleReader<'a>(&'a oracle::Connection);
impl Reader for LockedOracleReader<'_> {
    fn load(&self) -> Result<Vec<DbRow>, Error> {
        read_oracle(self.0, true)
    }
}

/// 返回单例技能配置查询 SQL；加锁模式使用 `NOWAIT` 避免请求线程长时间阻塞在锁等待上。
fn skill_config_query(lock: bool) -> &'static str {
    if lock {
        "SELECT generation,enabled_ids FROM n_ai_skill_config WHERE singleton_id=:singleton_id FOR UPDATE NOWAIT"
    } else {
        "SELECT generation,enabled_ids FROM n_ai_skill_config WHERE singleton_id=:singleton_id"
    }
}

/// 访问技能配置表前校验 `ai-skills` schema 就绪快照，防止在未迁移库上执行不兼容 SQL。
fn verify_schema(connection: &::oracle::Connection) -> Result<(), Error> {
    let snapshot = crate::auth::readiness::collect_ai_skill_snapshot(connection)
        .map_err(|_| Error::Unavailable)?;
    crate::auth::readiness::validate_feature_snapshot(&snapshot, "ai-skills")
        .map_err(|_| Error::Unavailable)
}

/// 执行单例配置查询，最多拉取 2 行以便上层识别意外的重复单例记录。
fn read_oracle(connection: &::oracle::Connection, lock: bool) -> Result<Vec<DbRow>, Error> {
    verify_schema(connection)?;
    let binds = bind_values(BindMap::from([("singleton_id".into(), DbValue::I64(1))]));
    let mut rows = connection
        .query_named(skill_config_query(lock), &bind_refs(&binds))
        .map_err(|_| Error::Unavailable)?;
    let mut output = Vec::new();
    for _ in 0..2 {
        let Some(row) = rows.next().transpose().map_err(|_| Error::Unavailable)? else {
            break;
        };
        output.push(oracle_row_to_db_row(&row).map_err(|_| Error::Unavailable)?)
    }
    Ok(output)
}
/// 从 Oracle 无锁读取最新技能配置。
/// `actor` comes from authenticated backend identity, not client input.
pub fn load_from_oracle(connection: &oracle::Connection, actor: i64) -> Result<Config, Error> {
    load(&OracleReader(connection), actor)
}
/// 在调用方事务中以 `FOR UPDATE NOWAIT` 锁定并读取当前技能配置。
/// Caller owns the transaction and must finish promptly; never hold the lock during inference.
pub fn lock_from_oracle(connection: &oracle::Connection, actor: i64) -> Result<Config, Error> {
    load(&LockedOracleReader(connection), actor)
}

/// 运维命令解析后的三种执行模式：离线预检、线上状态查询、条件发布。
enum Maintenance {
    Plan(Vec<String>),
    Status,
    Publish { expected: i64, enabled: Vec<String> },
}

/// 严格解析运维 CLI 参数，要求模式互斥、数值无前导零且启用列表通过 `Registry` 白名单校验。
fn parse_command(args: &[String]) -> Result<Maintenance, &'static str> {
    let (mut mode, mut expected, mut enabled) = (None, None, None);
    let mut args = args.iter().map(String::as_str);
    while let Some(arg) = args.next() {
        match arg {
            "--plan" | "--status" | "--publish" if mode.is_none() => mode = Some(arg),
            "--expected" if expected.is_none() => {
                let value = args.next().ok_or("INVALID_ARGUMENTS")?;
                let parsed = value.parse::<i64>().map_err(|_| "INVALID_ARGUMENTS")?;
                // 要求非负、未达最大代次上限且规范十进制表示与原字符串一致（拒绝 "01" / "+1" 等）
                if parsed < 0
                    || parsed >= write_contract().max_generation
                    || parsed.to_string() != value
                {
                    return Err("INVALID_ARGUMENTS");
                }
                expected = Some(parsed);
            }
            "--enabled-json" if enabled.is_none() => {
                let value = args
                    .next()
                    .filter(|value| value.len() <= 512)
                    .ok_or("INVALID_ARGUMENTS")?;
                let mut ids: Vec<String> =
                    serde_json::from_str(value).map_err(|_| "INVALID_ARGUMENTS")?;
                Registry::new(&ids).map_err(|_| "SKILL_CONFIG_INVALID_INPUT")?;
                // 排序以保证持久化 JSON 表达确定一致
                ids.sort_unstable();
                enabled = Some(ids);
            }
            _ => return Err("INVALID_ARGUMENTS"),
        }
    }
    match (mode.unwrap_or("--plan"), expected, enabled) {
        ("--plan", None, enabled) => Ok(Maintenance::Plan(enabled.unwrap_or_default())),
        ("--status", None, None) => Ok(Maintenance::Status),
        ("--publish", Some(expected), Some(enabled)) => {
            Ok(Maintenance::Publish { expected, enabled })
        }
        _ => Err("INVALID_ARGUMENTS"),
    }
}

/// 读取并校验运维操作所需的 Oracle 连接参数，构建单连接配置（不预建连接池）。
fn maintenance_config(
    env: impl Fn(&str) -> Option<String>,
) -> Result<crate::config::env::OracleConfig, &'static str> {
    const INVALID: &str = "SKILL_CONFIG_CONFIGURATION_INVALID";
    let shared = |key: &str| crate::config::env::shared_native_value(&env, key);
    let required = |name| {
        shared(name)
            .filter(|value| !value.trim().is_empty())
            .ok_or(INVALID)
    };
    let host = required("ORACLE_HOST")?;
    let service_name = required("ORACLE_SERVICE_NAME")?;
    // 拦截 EZConnect / TNS 描述符特殊分隔字符，防止连接串注入
    if [&host, &service_name]
        .iter()
        .any(|value| value.contains(['(', ')', '/', '=', ' ', '\t', '\r', '\n']))
    {
        return Err(INVALID);
    }
    let port = shared("ORACLE_PORT")
        .filter(|value| !value.is_empty())
        .map_or(Ok(1521), |value| value.parse::<u16>())
        .map_err(|_| INVALID)?;
    if port == 0 {
        return Err(INVALID);
    }
    Ok(crate::config::env::OracleConfig {
        host,
        port,
        service_name,
        user: required("ORACLE_USER")?,
        password: required("ORACLE_PASSWORD")?,
        pool_min: 0,
        pool_max: 1,
    })
}

/// 在数据库事务内按期望代次执行原子发布：`expected == 0` 为首次插入，其余为 CAS 条件更新。
fn apply_publication(
    tx: &impl crate::db::tx::Transaction,
    expected: i64,
    enabled: &[String],
) -> Result<Value, &'static str> {
    let encoded = serde_json::to_string(enabled).map_err(|_| "SKILL_CONFIG_WRITE_FAILED")?;
    let mut binds = BindMap::from([("enabled_ids".into(), DbValue::String(encoded))]);
    let queries = &write_contract().queries;
    let query = if expected == 0 {
        &queries.insert
    } else {
        binds.insert("expected_generation".into(), DbValue::I64(expected));
        &queries.update
    };
    match tx.execute(query, binds) {
        // 精确更新 1 行后提交；若 commit 失败则状态未知，返回专用不确定错误码供人工核对
        Ok(1) => tx.commit().map_err(|_| "SKILL_CONFIG_COMMIT_UNCERTAIN")?,
        // CAS 条件未命中，说明并发发布已推进代次
        Ok(0) => {
            tx.rollback().map_err(|_| "SKILL_CONFIG_WRITE_FAILED")?;
            return Err("SKILL_CONFIG_CONFLICT");
        }
        // 首次插入触发 Oracle ORA-00001 唯一键冲突，说明表已被其他进程初始化
        Err(DbError::Oracle(error))
            if expected == 0 && error.db_error().is_some_and(|e| e.code() == 1) =>
        {
            tx.rollback().map_err(|_| "SKILL_CONFIG_WRITE_FAILED")?;
            return Err("SKILL_CONFIG_CONFLICT");
        }
        _ => {
            let _ = tx.rollback();
            return Err("SKILL_CONFIG_WRITE_FAILED");
        }
    }
    Ok(json!({"generation":expected + 1,"enabled":enabled}))
}

/// 执行技能配置运维命令：先解析并校验参数，离线 `--plan` 直接返回，在线模式操作完毕后显式关闭连接。
/// Trusted operator command. The offline plan checks input before reading any credentials.
pub fn maintain_skills(
    args: &[String],
    env: impl Fn(&str) -> Option<String>,
) -> Result<Value, &'static str> {
    let mode = parse_command(args)?;
    // 离线预检不读取任何数据库环境变量或建立连接
    if let Maintenance::Plan(enabled) = mode {
        return Ok(json!({"mode":"plan","enabled":enabled,"connected":false}));
    }
    let connection = db_oracle::connect(&maintenance_config(env)?)
        .map_err(|_| "SKILL_CONFIG_OPERATION_FAILED")?;
    let result = (|| match mode {
        Maintenance::Status => {
            let rows =
                read_oracle(&connection, false).map_err(|_| "SKILL_CONFIG_OPERATION_FAILED")?;
            let config = decode_config(&rows).map_err(|_| "SKILL_CONFIG_OPERATION_FAILED")?;
            Ok(match config {
                Some(config) => {
                    json!({"mode":"status","generation":config.generation,"enabled":config.registry.enabled_ids()})
                }
                None => json!({"mode":"status","initialized":false}),
            })
        }
        Maintenance::Publish { expected, enabled } => {
            verify_schema(&connection).map_err(|_| "SKILL_CONFIG_WRITE_FAILED")?;
            apply_publication(&OracleTx::new(&connection), expected, &enabled)
        }
        Maintenance::Plan(_) => unreachable!(),
    })();
    connection
        .close()
        .map_err(|_| "SKILL_CONFIG_CONNECTION_CLOSE_FAILED")?;
    result
}

#[cfg(test)]
mod tests {
    #[test]
    fn lock_is_nonblocking_and_regular_reads_do_not_lock() {
        assert!(super::skill_config_query(true).ends_with(" FOR UPDATE NOWAIT"));
        assert!(!super::skill_config_query(false).contains("FOR UPDATE"));
    }

    #[test]
    fn maintenance_plan_is_offline_and_validates_its_input() {
        let args = |values: &[&str]| {
            values
                .iter()
                .map(|value| (*value).to_owned())
                .collect::<Vec<_>>()
        };
        let offline = |_: &str| -> Option<String> { panic!("plan read Oracle configuration") };
        let plan = super::maintain_skills(
            &args(&["--enabled-json", r#"["writing-draft","knowledge-answer"]"#]),
            offline,
        )
        .unwrap();
        assert_eq!(
            plan,
            serde_json::json!({"mode":"plan","enabled":["knowledge-answer","writing-draft"],"connected":false})
        );
        assert!(super::maintain_skills(
            &args(&["--publish", "--expected", "01", "--enabled-json", "[]"]),
            offline
        )
        .is_err());
        assert!(
            super::maintain_skills(&args(&["--status", "--enabled-json", "[]"]), offline).is_err()
        );
    }
}
