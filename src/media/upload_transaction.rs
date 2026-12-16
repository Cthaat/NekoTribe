//! Persist a published media object and map its ready row in one transaction.
// 媒体上传数据库事务编排模块：在单个 Oracle 事务内完成取号、Schema 就绪校验、资产插入（含预览字段）与回读映射。
// 上游：由 `src/media/upload.rs` 通过仓库调用 `execute`，直传完成链路调用 `insert_reserved`。
// 下游：依赖 `auth::readiness` 校验媒体表结构、`OracleTx` 执行 SQL，以及 `private_read::content_url` 构造私密内容路径。
// 关键不变量：失败结果显式标注 `cleanup_safe`，仅在确认事务未提交（未写入或回滚成功）时允许上层删除已发布对象。

use crate::{
    auth::readiness,
    db::{
        oracle::{bind_refs, bind_values, BindMap},
        row::{oracle_row_to_db_row, DbRow},
        tx::OracleTx,
        value::DbValue,
    },
};

/// 探测 `n_media_assets.access_scope` 列是否已就绪的零行预检 SQL。
pub(crate) const PRIVATE_SCOPE_PREFLIGHT_SQL: &str =
    "SELECT access_scope FROM n_media_assets WHERE 1 = 0";

/// 私密媒体资产所属的业务访问域，用于划分存储前缀与后续鉴权策略。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PrivateScope {
    /// 私信/聊天附件域。
    Chat,
    /// 受限帖子附件域。
    Post,
}

// 私密作用域与存储键/数据库枚举字符串的映射实现
impl PrivateScope {
    /// 返回写入数据库 `access_scope` 列及 `private/<scope>/` 路径段的小写标识。
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Chat => "chat",
            Self::Post => "post",
        }
    }
}

/// 媒体资产的访问控制模式。
#[derive(Clone, Debug)]
pub enum MediaAccess {
    /// 公开可读媒体，携带规范化后的公开访问 URL。
    Public(String),
    /// 私密受控媒体，需经由受鉴权的内容接口按 `media_id` 读取。
    Private(PrivateScope),
}

/// 单次媒体上传入库所需的全部已校验元数据与可选预览派生信息。
#[derive(Clone, Debug)]
pub struct MediaUpload {
    pub user_id: i64,
    pub size: i64,
    pub key: String,
    pub access: MediaAccess,
    pub filename: String,
    pub media_type: String,
    pub mime_type: String,
    pub width: Option<f64>,
    pub height: Option<f64>,
    pub duration: Option<f64>,
    pub thumbnail_url: Option<String>,
    pub preview: Option<super::preview::Preview>,
    pub alt_text: Option<String>,
    pub description: Option<String>,
}

/// 媒体入库事务的执行结果。
/// 失败分支通过 `cleanup_safe` 明确告知上层是否可以安全回收已写入对象存储的文件，
/// 通过 `schema_unavailable` 区分表结构未就绪（返回 503）与普通内部错误（返回 500）。
#[derive(Debug)]
pub enum MediaUploadOutcome<T> {
    /// 事务提交成功并返回映射后的响应载体。
    Created(T),
    /// 事务失败。
    Failed {
        /// 为 `true` 表示数据库确定未持久化该记录，上层可安全删除已发布的对象及派生图。
        cleanup_safe: bool,
        /// 为 `true` 表示媒体相关表结构未通过就绪校验。
        schema_unavailable: bool,
    },
}

// MediaUploadOutcome 状态判断辅助方法
impl<T> MediaUploadOutcome<T> {
    /// 判断本次失败是否确认未落库，从而允许调用方清理已发布的存储对象。
    pub fn cleanup_safe(&self) -> bool {
        matches!(
            self,
            Self::Failed {
                cleanup_safe: true,
                ..
            }
        )
    }
    #[cfg(test)]
    fn is_success(&self) -> bool {
        matches!(self, Self::Created(_))
    }
}

/// 媒体入库事务步骤抽象，便于单测注入故障以验证步骤顺序与回滚/清理语义。
trait MediaTransaction {
    fn next_id(&self) -> Result<i64, ()>;
    fn check_schema(&self) -> Result<(), ()>;
    fn insert(&self, id: i64, input: &MediaUpload) -> Result<(), ()>;
    fn read(&self, id: i64) -> Result<DbRow, ()>;
    fn commit(&self) -> Result<(), ()>;
    fn rollback(&self) -> Result<(), ()>;
}

/// 按固定顺序执行媒体入库状态机：入参不变量检查 -> 序列取号 -> Schema 检查 -> 插入/回读/映射 -> 提交。
/// 任何插入、回读或 DTO 映射失败均先尝试回滚（仅回滚成功时 `cleanup_safe=true`）；
/// `commit` 阶段出错因数据库提交状态不可知，强制 `cleanup_safe=false` 防止误删已引用的存储对象。
fn run<T>(
    tx: &impl MediaTransaction,
    input: &MediaUpload,
    map: impl FnOnce(DbRow) -> Result<T, ()>,
) -> MediaUploadOutcome<T> {
    let failed = |cleanup_safe, schema_unavailable| MediaUploadOutcome::Failed {
        cleanup_safe,
        schema_unavailable,
    };
    // 校验访问模式不变量：公开媒体必须有非空 URL；私密媒体键前缀须匹配作用域且绝不附带公开缩略图/预览图
    let valid_access = match &input.access {
        MediaAccess::Public(url) => !url.is_empty(),
        MediaAccess::Private(scope) => {
            let prefix = format!("private/{}/", scope.as_str());
            input.key.starts_with(&prefix) && input.thumbnail_url.is_none() && input.preview.is_none()
        }
    };
    if input.user_id <= 0 || input.size <= 0 || input.key.is_empty() || !valid_access {
        return failed(true, false);
    }
    // 尚未发起任何 DML 写入，取号或 Schema 校验失败均安全可清理
    let id = match tx.next_id() {
        Ok(id) if id > 0 => id,
        _ => return failed(true, false),
    };
    if tx.check_schema().is_err() {
        return failed(true, true);
    }
    // 在提交前完成回读与响应 DTO 映射，避免映射失败后数据库已提交导致不一致
    let row = match tx
        .insert(id, input)
        .and_then(|()| tx.read(id))
        .and_then(map)
    {
        Ok(row) => row,
        Err(()) => return failed(tx.rollback().is_ok(), false),
    };
    // commit 返回错误时无法确认服务端是否已完成落盘，保守禁止清理已发布对象
    if tx.commit().is_err() {
        return failed(false, false);
    }
    MediaUploadOutcome::Created(row)
}

/// 基于真实 Oracle 连接的 `MediaTransaction` 实现。
struct OracleMediaTransaction<'a>(&'a oracle::Connection);

// Oracle 数据库媒体入库事务操作实现
impl MediaTransaction for OracleMediaTransaction<'_> {
    fn next_id(&self) -> Result<i64, ()> {
        self.0
            .query_row_as::<i64>("SELECT seq_media_id.NEXTVAL FROM dual", &[])
            .map_err(|_| ())
    }
    fn check_schema(&self) -> Result<(), ()> {
        let snapshot = readiness::collect_media_snapshot(self.0).map_err(|_| ())?;
        readiness::validate_feature_snapshot(&snapshot, "media").map_err(|_| ())
    }
    fn insert(&self, id: i64, input: &MediaUpload) -> Result<(), ()> {
        let optional_number = |v: Option<f64>| v.map(DbValue::F64).unwrap_or(DbValue::Null);
        let optional_text =
            |v: &Option<String>| DbValue::from_option_string(v.clone().filter(|s| !s.is_empty()));
        // 私密媒体的 public_url 写入受鉴权保护的内容读取 API 路径，而非对象存储直链
        let public_url = match &input.access {
            MediaAccess::Public(url) => url.clone(),
            MediaAccess::Private(_) => super::private_read::content_url(id).ok_or(())?,
        };
        let mut binds = BindMap::from([
            ("media_id".into(), DbValue::I64(id)),
            ("owner_user_id".into(), DbValue::I64(input.user_id)),
            (
                "media_type".into(),
                DbValue::String(input.media_type.clone()),
            ),
            ("file_name".into(), DbValue::String(input.filename.clone())),
            ("storage_key".into(), DbValue::String(input.key.clone())),
            ("public_url".into(), DbValue::String(public_url)),
            ("file_size".into(), DbValue::I64(input.size)),
            ("mime_type".into(), DbValue::String(input.mime_type.clone())),
            ("width".into(), optional_number(input.width)),
            ("height".into(), optional_number(input.height)),
            ("duration".into(), optional_number(input.duration)),
            ("thumbnail_url".into(), optional_text(&input.thumbnail_url)),
            ("alt_text".into(), optional_text(&input.alt_text)),
            ("description".into(), optional_text(&input.description)),
        ]);
        // 公开上传不依赖新增的 access_scope 列以兼容旧 Schema；私密上传则显式写入 access_scope
        let sql = match &input.access {
            MediaAccess::Public(_) => "INSERT INTO n_media_assets (media_id,owner_user_id,media_type,file_name,storage_key,public_url,file_size,mime_type,width,height,duration,thumbnail_url,alt_text,description,status) VALUES (:media_id,:owner_user_id,:media_type,:file_name,:storage_key,:public_url,:file_size,:mime_type,:width,:height,:duration,:thumbnail_url,:alt_text,:description,'ready')",
            MediaAccess::Private(scope) => {
                binds.insert("access_scope".into(), DbValue::String(scope.as_str().into()));
                "INSERT INTO n_media_assets (media_id,owner_user_id,media_type,file_name,storage_key,public_url,file_size,mime_type,width,height,duration,thumbnail_url,alt_text,description,status,access_scope) VALUES (:media_id,:owner_user_id,:media_type,:file_name,:storage_key,:public_url,:file_size,:mime_type,:width,:height,:duration,:thumbnail_url,:alt_text,:description,'ready',:access_scope)"
            }
        };
        let tx=OracleTx::new(self.0);
        let result=tx.execute(sql,binds).map_err(|_|())?;
        if result.rows_affected!=1{return Err(())}
        // 仅当存在解码生成的预览图时才更新扩展列 blurhash / medium_storage_key
        let Some(preview)=&input.preview else{return Ok(())};
        let binds=BindMap::from([("id".into(),DbValue::I64(id)),("blur".into(),DbValue::String(preview.hash.clone())),("medium".into(),DbValue::String(preview.medium_key.clone()))]);
        match tx.execute("UPDATE n_media_assets SET blurhash=:blur,medium_storage_key=:medium WHERE media_id=:id", binds) {
            Ok(result) if result.rows_affected == 1 => Ok(()),
            _ => Err(()),
        }
    }
    fn read(&self, id: i64) -> Result<DbRow, ()> {
        let values = bind_values(BindMap::from([("media_id".into(), DbValue::I64(id))]));
        let refs = bind_refs(&values);
        // 预览特性开启时读取全列以附带 blurhash/medium 信息，否则使用显式基础列集合兼容旧 Schema
        let sql=if super::preview::enabled() {"SELECT * FROM n_media_assets WHERE media_id=:media_id"} else {"SELECT media_id,media_type,file_name,public_url,file_size,mime_type,width,height,duration,thumbnail_url,alt_text,description,status,created_at FROM n_media_assets WHERE media_id=:media_id"};
        let mut rows = self.0.query_named(sql, &refs).map_err(|_| ())?;
        let row = rows.next().ok_or(())?.map_err(|_| ())?;
        let result = oracle_row_to_db_row(&row).map_err(|_| ())?;
        // 断言主键唯一，防止异常数据返回多行
        if rows.next().is_some() {
            return Err(());
        }
        Ok(result)
    }
    fn commit(&self) -> Result<(), ()> {
        OracleTx::new(self.0).commit().map_err(|_| ())
    }
    fn rollback(&self) -> Result<(), ()> {
        OracleTx::new(self.0).rollback().map_err(|_| ())
    }
}

/// 在调用方已开启的事务中写入预分配 `media_id` 的媒体记录并回读（供 B13 分片直传完成路径复用，不自行提交）。
pub(crate) fn insert_reserved(db:&oracle::Connection,id:i64,input:&MediaUpload)->Result<DbRow,crate::db::oracle::DbError>{
    let tx=OracleMediaTransaction(db);
    tx.insert(id,input).and_then(|()|tx.read(id)).map_err(|_|crate::db::oracle::DbError::SchemaNotReady)
}

/// 在给定 Oracle 连接上执行完整的媒体上传原子事务，并通过 `map` 将回读行转换为业务响应对象。
pub fn execute<T>(
    connection: &oracle::Connection,
    input: &MediaUpload,
    map: impl FnOnce(DbRow) -> Result<T, ()>,
) -> MediaUploadOutcome<T> {
    run(&OracleMediaTransaction(connection), input, map)
}

#[cfg(test)]
impl MediaUpload {
    fn test_input() -> Self {
        Self {
            user_id: 1,
            size: 1,
            key: "posts/a".into(),
            access: MediaAccess::Public("/storage/posts/a".into()),
            filename: "a".into(),
            media_type: "image".into(),
            mime_type: "image/png".into(),
            width: None,
            height: None,
            duration: None,
            thumbnail_url: None,
            preview: None,
            alt_text: None,
            description: None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    struct Fake {
        fail: &'static str,
        calls: RefCell<Vec<&'static str>>,
    }

    impl MediaTransaction for Fake {
        fn next_id(&self) -> Result<i64, ()> {
            self.calls.borrow_mut().push("sequence");
            if self.fail == "sequence" {
                Err(())
            } else {
                Ok(12)
            }
        }
        fn check_schema(&self) -> Result<(), ()> {
            self.calls.borrow_mut().push("schema");
            if self.fail == "schema" {
                Err(())
            } else {
                Ok(())
            }
        }
        fn insert(&self, _: i64, _: &MediaUpload) -> Result<(), ()> {
            self.calls.borrow_mut().push("insert");
            if self.fail == "insert" || self.fail == "rollback" {
                Err(())
            } else {
                Ok(())
            }
        }
        fn read(&self, _: i64) -> Result<DbRow, ()> {
            self.calls.borrow_mut().push("read");
            if self.fail == "read" {
                Err(())
            } else {
                Ok(DbRow::new())
            }
        }
        fn commit(&self) -> Result<(), ()> {
            self.calls.borrow_mut().push("commit");
            if self.fail == "commit" {
                Err(())
            } else {
                Ok(())
            }
        }
        fn rollback(&self) -> Result<(), ()> {
            self.calls.borrow_mut().push("rollback");
            if self.fail == "rollback" {
                Err(())
            } else {
                Ok(())
            }
        }
    }

    #[test]
    fn transaction_cleanup_safety_and_order() {
        for (failure, cleanup, expected) in [
            ("sequence", true, vec!["sequence"]),
            ("schema", true, vec!["sequence", "schema"]),
            (
                "insert",
                true,
                vec!["sequence", "schema", "insert", "rollback"],
            ),
            (
                "read",
                true,
                vec!["sequence", "schema", "insert", "read", "rollback"],
            ),
            (
                "rollback",
                false,
                vec!["sequence", "schema", "insert", "rollback"],
            ),
            (
                "commit",
                false,
                vec!["sequence", "schema", "insert", "read", "commit"],
            ),
            (
                "",
                false,
                vec!["sequence", "schema", "insert", "read", "commit"],
            ),
        ] {
            let fake = Fake {
                fail: failure,
                calls: RefCell::new(Vec::new()),
            };
            let outcome = run(&fake, &MediaUpload::test_input(), Ok);
            assert_eq!(outcome.cleanup_safe(), cleanup, "{failure}");
            assert_eq!(outcome.is_success(), failure.is_empty(), "{failure}");
            assert_eq!(*fake.calls.borrow(), expected, "{failure}");
        }
    }

    #[test]
    fn failed_response_mapping_rolls_back_before_commit() {
        let fake = Fake {
            fail: "",
            calls: RefCell::new(Vec::new()),
        };
        let outcome = run(&fake, &MediaUpload::test_input(), |_| Err::<(), _>(()));
        assert!(outcome.cleanup_safe());
        assert_eq!(
            *fake.calls.borrow(),
            ["sequence", "schema", "insert", "read", "rollback"]
        );
    }
}
