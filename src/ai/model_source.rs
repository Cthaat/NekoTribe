// 本地模型配置文件节流热加载模块。
// 供写作、审核与运维等模块按需读取磁盘上的模型路由 JSON，通过 1 秒级轮询节流与严格递增修订号保护，
// 确保非法或陈旧的文件修改不会覆盖当前已经生效的合法模型配置。

use std::{
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use super::model_config::ModelRouter;

/// 模型配置文件最大允许字节数（与 `ModelRouter::from_json` 限制保持一致）。
const MAX_BYTES: usize = 65536;

/// 带节流缓存与单调修订号保护的本地模型配置文件句柄。
pub(super) struct ModelFile {
    path: PathBuf,
    state: Mutex<FileState>,
}

/// `ModelFile` 内部受互斥锁保护的热加载状态快照。
#[derive(Default)]
struct FileState {
    next_check: Option<Instant>,
    active: Option<Arc<str>>,
    revision: u64,
}

impl PartialEq for ModelFile {
    fn eq(&self, other: &Self) -> bool {
        self.path == other.path
    }
}

impl Eq for ModelFile {}

impl ModelFile {
    /// 创建指向指定配置文件路径的热加载句柄（首次 `load` 时才实际读取磁盘）。
    pub(super) fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            state: Mutex::new(FileState::default()),
        }
    }

    /// 在 Tokio 阻塞线程池中异步获取当前激活的模型配置文本。
    pub(super) async fn load(self: Arc<Self>) -> Option<Arc<str>> {
        tokio::task::spawn_blocking(move || self.load_blocking())
            .await
            .ok()?
    }

    /// 节流检查磁盘配置文件：每秒至多重新读取校验一次，仅当新修订号严格大于当前值时切换缓存。
    fn load_blocking(&self) -> Option<Arc<str>> {
        let mut state = self.state.lock().ok()?;
        let now = Instant::now();
        if state.next_check.is_none_or(|next| now >= next) {
            state.next_check = Some(now + Duration::from_secs(1));
            if let Some((raw, revision)) = read_candidate(&self.path) {
                // 单调递增保护：防止回滚旧文件或写入未递增修订号导致配置倒退。
                if revision > state.revision {
                    state.active = Some(raw.into());
                    state.revision = revision;
                }
            }
        }
        state.active.clone()
    }
}

/// 读取候选配置文件并通过 `ModelRouter::from_json` 完整校验后提取修订号。
fn read_candidate(path: &Path) -> Option<(String, u64)> {
    let raw = read_utf8(path).ok()?;
    let router = ModelRouter::from_json(&raw).ok()?;
    let revision = router.select("knowledge", &[]).ok()?.configuration_revision;
    Some((raw, revision))
}

/// 有界读取普通 UTF-8 文件：拒绝非普通文件及超过 `MAX_BYTES` 的大文件以防内存滥用。
pub(super) fn read_utf8(path: &Path) -> io::Result<String> {
    if !fs::metadata(path)?.is_file() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut bytes = Vec::new();
    // 多读 1 字节作为超限哨兵，避免读取超大文件至内存。
    File::open(path)?
        .take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_BYTES {
        return Err(io::ErrorKind::InvalidData.into());
    }
    String::from_utf8(bytes).map_err(|_| io::ErrorKind::InvalidData.into())
}
