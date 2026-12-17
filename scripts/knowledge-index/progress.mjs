/**
 * 知识库索引长耗时任务（build / sync / watch 等）的节流进度上报器。
 * 阶段变更时立即以结构化 JSON 输出至 stderr，同一阶段内按 10 秒间隔限频，防止批量写入阶段刷屏日志。
 */
const intervalMs = 10000;

/** 创建带阶段感知与时间节流的进度回调函数。 */
export function indexProgress(mode, {write = console.error, now = () => performance.now()} = {}) {
  let previousStage;
  let reportedAt = 0;
  return ({stage, sources, points, reused}) => {
    const time = now();
    // 同一阶段内未满节流间隔时跳过输出；切换新阶段立即刷新
    if (stage === previousStage && time - reportedAt < intervalMs) return;
    previousStage = stage;
    reportedAt = time;
    write(JSON.stringify({type:'index-progress',mode,stage,sources,points,reused}));
  };
}
