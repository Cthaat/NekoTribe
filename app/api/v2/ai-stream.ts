// AI 流式响应（SSE）解码器：被 client.ts 在携带 onDelta 回调时调用，
// 负责将服务端 text/event-stream 字节流按事件帧拆包，持续回调 delta 文本并返回最终 done 载荷或抛出 failed 业务错误。

// 流式增量文本片段回调签名
export type GenerationDelta = (text: string) => void;

// 消费 AI 生成接口的 SSE ReadableStream：解析 event/data 双行协议并在退出时保证释放 reader
export async function readAiStream<T>(
  stream: ReadableStream<Uint8Array>,
  onDelta: GenerationDelta
): Promise<T> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const chunk = await reader.read();
      // 流提前关闭而未收到 done/failed 终态事件时判定为异常中断
      if (chunk.done) throw new Error('AI stream ended without a result');
      // 启用 stream: true 以避免跨分片的多字节 UTF-8 字符被截断乱码
      buffer += decoder.decode(chunk.value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const lines = buffer.slice(0, boundary).split('\n');
        buffer = buffer.slice(boundary + 2);
        const event = lines.find(line => line.startsWith('event: '))?.slice(7);
        const json = lines.find(line => line.startsWith('data: '))?.slice(6);
        if (event && json) {
          const payload = JSON.parse(json) as { text?: string; data?: T; code?: number; message?: string };
          if (event === 'delta' && typeof payload.text === 'string') onDelta(payload.text);
          if (event === 'done' && payload.code === 200 && 'data' in payload) return payload.data as T;
          if (event === 'failed') {
            // 将 5 位业务错误码（如 42901、50001）高三位映射回标准 HTTP statusCode 供上层错误处理复用
            throw Object.assign(new Error(payload.message ?? 'Generation failed'), {
              statusCode: Math.floor((payload.code ?? 50001) / 100), data: payload
            });
          }
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
  } finally {
    // 无论正常返回、业务失败或上游中断，均取消底层流以释放网络连接
    await reader.cancel().catch(() => undefined);
  }
}
