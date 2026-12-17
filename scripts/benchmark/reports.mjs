// 跨后端对比（parity）与性能基准（benchmark）报告生成器：
// 将上游执行器产出的已归一化/脱敏结果渲染为可读 Markdown 表格报告，并与原始 JSON 一并以 0o600 权限落盘。
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const backends = ['nuxt', 'go', 'rust'];
const workloads = {
  feed: 'Feed read',
  profile: 'Public profile read',
  createPost: 'Post creation',
  likePost: 'Post like',
  refresh: 'Session refresh',
  websocketBroadcast: 'WebSocket channel message receipt',
  aiWriting: 'AI writing generation',
};
const unavailable = 'Unavailable';
const numberFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 });

/** 渲染标准 GFM 表格（自动对所有单元格执行换行清理与 Markdown 特殊字符转义） */
function table(headers, rows) {
  const row = (values) => `| ${values.map(cell).join(' | ')} |`;
  return [row(headers), row(headers.map(() => '---')), ...rows.map(row)].join('\n');
}

/** 清洗并转义单个表格单元，防止控制符或管道/反引号破坏表格结构 */
function cell(value) {
  return String(value ?? unavailable)
    .replace(/[\r\n\t]/g, ' ')
    .replace(/[\\|`*_[\]<>]/g, '\\$&');
}

/** 将三态布尔结果（true / false / 其他）映射为人类可读结论标签 */
function verdict(passed) {
  if (passed === true) return 'Passed';
  if (passed === false) return 'Failed';
  return unavailable;
}

/** 格式化有限数值（最多保留 3 位小数），缺失或 NaN/Infinity 统一显示 Unavailable */
function measurement(value) {
  return Number.isFinite(value) ? numberFormat.format(value) : unavailable;
}

/** 将单条一致性差异对象的非空诊断字段拼接为紧凑单行摘要 */
function differenceDetails(difference) {
  return [
    difference.reason,
    difference.action,
    difference.probe,
    difference.reference && `Reference ${difference.reference}`,
    difference.path && `Path ${difference.path}`,
    'expected' in difference && `Expected ${JSON.stringify(difference.expected) ?? 'missing'}`,
    'actual' in difference && `Observed ${JSON.stringify(difference.actual) ?? 'missing'}`,
  ].filter(Boolean).join(' · ') || unavailable;
}

/** 渲染行为一致性（parity）Markdown 报告，涵盖总览、三端结果、差异明细、单步证据与清理记录 */
function parityMarkdown(result) {
  const differences = result.differences ?? [];
  const targetRows = [];
  const stepRows = [];
  const cleanupRows = [];
  for (const backend of backends) {
    const target = result.targets?.[backend];
    const cases = target?.cases;
    targetRows.push([backend, verdict(target?.passed), cases?.length]);
    for (const testCase of cases ?? []) {
      for (const step of testCase.steps ?? []) {
        const probe = step.probe;
        stepRows.push([
          backend,
          testCase.id,
          step.id,
          step.status,
          probe ? `${probe.name} · ${verdict(probe.passed)}` : '—',
          step.error ?? '—',
        ]);
      }
    }
    for (const action of target?.cleanup ?? []) {
      cleanupRows.push([backend, action.action, verdict(action.passed), action.reason ?? '—']);
    }
  }

  return [
    '# NekoTribe backend parity',
    table(['Result', 'Differences'], [[verdict(result.passed), differences.length]]),
    '## Backend results',
    table(['Backend', 'Result', 'Recorded cases'], targetRows),
    '## Differences',
    differences.length
      ? table(
          ['Backend', 'Case', 'Step', 'Kind', 'Details'],
          differences.map((difference) => [
            difference.target,
            difference.caseId ?? '—',
            difference.stepId ?? '—',
            difference.kind,
            differenceDetails(difference),
          ]),
        )
      : 'No differences recorded.',
    '## Step evidence',
    stepRows.length
      ? table(['Backend', 'Case', 'Step', 'HTTP status', 'Oracle assertion', 'Error'], stepRows)
      : 'Step observations are unavailable.',
    ...(cleanupRows.length
      ? ['## Cleanup', table(['Backend', 'Action', 'Result', 'Reason'], cleanupRows)]
      : []),
    'The [JSON report](parity.json) contains the normalized response bodies and assertion results.',
  ].join('\n\n') + '\n';
}

/** 渲染性能基准（benchmark）Markdown 报告，涵盖配置参数、就绪冷启动/峰值 RSS 与 7 项工作负载统计表 */
function benchmarkMarkdown(result) {
  const settings = result.settings ?? {};
  const targetRows = [];
  const workloadRows = [];
  for (const backend of backends) {
    const target = result.targets?.[backend];
    targetRows.push([
      backend,
      measurement(target?.startupMs),
      measurement(target?.peakRssMiB),
      target?.error ?? (target ? '—' : unavailable),
    ]);
    for (const [key, label] of Object.entries(workloads)) {
      const workload = target?.workloads?.[key];
      workloadRows.push([
        backend,
        label,
        ...[
          'samples', 'successful', 'errors', 'cleanupErrors', 'qps', 'p50Ms', 'p95Ms', 'p99Ms',
        ].map((field) => measurement(workload?.[field])),
      ]);
    }
  }

  return [
    '# NekoTribe backend benchmark',
    table(
      ['Result', 'Requests per workload', 'Concurrency', 'Operation timeout (ms)', 'Startup timeout (ms)'],
      [[
        verdict(result.passed),
        measurement(settings.requests),
        measurement(settings.concurrency),
        measurement(settings.timeoutMs),
        measurement(settings.startupTimeoutMs),
      ]],
    ),
    '## Readiness and resident memory',
    table(['Backend', 'Startup to readiness (ms)', 'Peak sampled RSS (MiB)', 'Error'], targetRows),
    'Startup is measured from process launch until `/api/ready` returns success. RSS is the largest sampled resident memory value for the managed process.',
    '## Workload measurements',
    table(
      ['Backend', 'Workload', 'Samples', 'Successful', 'Errors', 'Cleanup errors', 'Successful ops/s', 'P50 (ms)', 'P95 (ms)', 'P99 (ms)'],
      workloadRows,
    ),
    'Throughput uses successful operations over wall-clock workload time. Latency percentiles use successful samples. WebSocket latency uses the matching frame receipt. Setup and cleanup are outside the measured workload.',
    'The [JSON report](benchmark.json) contains the full precision results.',
  ].join('\n\n') + '\n';
}

/** 按报告类型并发将 `<kind>.json` 与 `<kind>.md` 写入目标目录（自动建目录并限制权限为 0o600） */
export async function writeReports(outDir, kind, result) {
  const render = kind === 'parity' ? parityMarkdown : kind === 'benchmark' ? benchmarkMarkdown : null;
  if (!render) throw new Error('Unknown comparison report kind.');
  // The runners supply normalized observations and redacted errors.
  const json = `${JSON.stringify(result, null, 2)}\n`;
  const markdown = render(result);
  const directory = resolve(outDir);
  await mkdir(directory, { recursive: true });
  const jsonPath = join(directory, `${kind}.json`);
  const markdownPath = join(directory, `${kind}.md`);
  await Promise.all([
    writeFile(jsonPath, json, { encoding: 'utf8', mode: 0o600 }),
    writeFile(markdownPath, markdown, { encoding: 'utf8', mode: 0o600 }),
  ]);
  return { jsonPath, markdownPath };
}
