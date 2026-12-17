/**
 * 私密媒体文件流式落盘保存工具。
 * 职责：探测浏览器 File System Access API（`showSaveFilePicker`）能力，并将鉴权媒体可读流
 * 直接通过 `pipeTo` 写入本地文件句柄，避免大文件在内存中整块缓冲，同时支持 `AbortSignal` 全程取消与残余清理。
 */

/** File System Access API 返回的最小文件句柄接口约束。 */
interface SaveFileHandle {
  createWritable(): Promise<WritableStream<Uint8Array>>;
}

/** 浏览器保存文件选择器函数签名。 */
type SaveFilePicker = (options: { suggestedName: string }) => Promise<SaveFileHandle>;

/**
 * 探测当前浏览器是否提供 `window.showSaveFilePicker` 并返回绑定好 `window` 上下文的调用函数；
 * 不支持（如 Firefox/Safari 或非安全上下文）时返回 `undefined`，由上层回退到常规 Blob 下载。
 */
export function browserSaveFilePicker(): SaveFilePicker | undefined {
  const browser = window as Window & { showSaveFilePicker?: SaveFilePicker };
  return typeof browser.showSaveFilePicker === 'function'
    ? browser.showSaveFilePicker.bind(browser)
    : undefined;
}

/**
 * 先弹出本地保存路径选择器，再延迟打开私密媒体可读流并管道写入磁盘。
 * 关键不变量：
 * 1. 每个异步阶段前均检查 `signal.throwIfAborted()`，确保用户取消后不再拉取远程流或残留写入；
 * 2. 一旦拉流或写入失败/中止，调用 `target.abort()` 丢弃未完成的本地临时文件，并重新抛出原始错误。
 */
export async function savePrivateStream(
  pick: SaveFilePicker,
  filename: string,
  openBody: () => Promise<ReadableStream<Uint8Array>>,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  const handle = await pick({ suggestedName: filename });
  signal.throwIfAborted();
  const target = await handle.createWritable();
  try {
    signal.throwIfAborted();
    // 仅在用户确认保存路径且文件句柄就绪后才发起受保护媒体流请求
    const body = await openBody();
    await body.pipeTo(target, { signal });
  } catch (error) {
    // 中止并丢弃写入中的临时句柄，忽略二次 abort 异常以保留主错误
    await target.abort().catch(() => {});
    throw error;
  }
}
