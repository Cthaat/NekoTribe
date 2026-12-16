/**
 * Node 可读流有界字节读取工具。
 * 在把流数据缓冲进内存前逐块累计字节数（适用于 chunked 或缺失 `Content-Length` 的请求），
 * 一旦超出 `maxBytes` 即刻中止收集并安全排空底层流，防止内存膨胀与连接泄漏。
 */
import type { Readable } from 'node:stream';

/** Count stream bytes before retaining them, including requests without Content-Length. */
/**
 * 将可读流完整读取为 `Buffer`，累计字节数超过 `maxBytes`、流已结束/销毁或提前异常关闭时均 reject。
 */
export function readBoundedBody(stream: Readable, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const invalid = () => new Error('Invalid request body');
    // 已被消费完毕或已销毁的流无法再次安全读取
    if (stream.destroyed || stream.readableEnded) {
      reject(invalid());
      return;
    }

    const chunks: Buffer[] = [];
    let size = 0;
    // 集中解绑全部事件监听器，确保 Promise 落定后不残留闭包引用
    const cleanup = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
      stream.off('close', onClose);
    };
    const onError = () => {
      cleanup();
      reject(invalid());
    };
    const onClose = () => {
      // 流未触发正常 `end` 即关闭，视作客户端中断或传输不完整
      if (!stream.readableEnded) onError();
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks, size));
    };
    const onData = (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > maxBytes) {
        cleanup();
        // 超限时挂一次性静默 error 监听器并 resume 排空流，避免残留数据阻塞 keep-alive 或抛出未捕获异常
        const ignoreError = () => {};
        stream.once('error', ignoreError);
        stream.once('close', () => stream.off('error', ignoreError));
        stream.resume();
        reject(invalid());
        return;
      }
      chunks.push(bytes);
    };
    stream.on('error', onError);
    stream.on('close', onClose);
    stream.on('end', onEnd);
    stream.on('data', onData);
  });
}
