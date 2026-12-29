import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import contract from '../specifications/requirements/observability.json' with { type: 'json' };

const read = name => readFileSync(new URL('../docs/observability/' + name, import.meta.url), 'utf8');
const config = parse(read('prometheus.example.yml'));
const { groups } = parse(read('alerts.yml'));
const dashboard = JSON.parse(read('grafana-dashboard.json'));
const backends = ['nuxt', 'go', 'rust'];
const native = Object.entries(contract.metricFamilies).map(([name, { type }]) =>
  type === 'histogram' ? name + '_bucket' : name);
const workers = [
  'export_jobs_failed_total', 'export_jobs_pending', 'multipart_expired_cleaned_total',
  'knowledge_index_outbox_dead_total', 'knowledge_index_sync_lag_ms', 'knowledge_index_outbox_backlog',
  'push_delivery_outbox_backlog', 'push_delivery_dead_total', 'push_delivery_gone_cleaned_total',
  'push_delivery_sent_total', 'push_delivery_retried_total', 'push_delivery_dropped_total',
  'worker_heartbeat_timestamp_seconds', 'media_delete_outbox_backlog',
];
const expected = new Set([...native, ...workers, 'up', 'probe_success']);

test('operator guide lists the exact metric names used by the dashboard and rules', () => {
  const guide = read('README.md');
  for (const name of expected) assert.ok(guide.includes('`' + name + '`'), name);
});

// Enforce the subset used here: every vector is explicitly scoped to a job.
// Reject unrecognised bare identifiers too, including metrics without selectors.
function metrics(expr, panel = false) {
  const names = new Set();
  const rest = expr.replace(/([\w:]+)\{([^{}]+)\}/g, (_, name, labels) => {
    assert.ok(expected.has(name), 'unknown metric ' + name);
    if (name === 'worker_heartbeat_timestamp_seconds') assert.ok(labels.includes('workers="enabled"'));
    if (name === 'push_delivery_dead_total') assert.ok(!labels.includes('reason'));
    assert.match(labels, /(?:^|,)job=~?"nekotribe(?:-ready(?:\|nekotribe-redis)?|-redis)?"/);
    if (panel) assert.ok(labels.includes('backend=~"$backend"'), expr);
    names.add(name);
    return ' ';
  }).replace(/\b(?:by|on)\s*\((?:backend|instance|le|operation|result|reason|,\s*)+\)/g, '')
    .replace(/\[\d+[smhd]\]/g, '')
    .replace(/\b(?:rate|increase|histogram_quantile|sum|max|time|present_over_time|clamp_min|and|or|unless)\b/g, '');
  assert.doesNotMatch(rest, /[^\d\s.+*/(),><=\-]/, expr);
  let depth = 0;
  for (const char of rest) {
    if (char === '(') depth++;
    if (char === ')') assert.ok(--depth >= 0, expr);
  }
  assert.equal(depth, 0, expr);
  assert.ok(names.size, expr);
  return names;
}

test('scrapes point to all native backends, authenticated metrics and independent blackbox probes', () => {
  assert.deepEqual(config.rule_files, ['alerts.yml']);
  assert.equal(config.global.scrape_interval, '15s');
  const jobs = config.scrape_configs;
  assert.deepEqual(jobs.map(job => job.job_name), ['nekotribe', 'nekotribe-ready', 'nekotribe-redis']);
  for (const job of jobs) {
    assert.deepEqual(job.static_configs.map(target => target.labels.backend), backends);
    for (const target of job.static_configs) assert.equal(target.targets.length, 1);
  }
  const [app, ready, redis] = jobs;
  assert.equal(app.metrics_path, contract.metricsPath);
  assert.equal(app.scheme, 'https');
  assert.deepEqual(app.authorization, { type: 'Bearer', credentials_file: '/run/secrets/nekotribe_metrics_token' });
  for (const probe of [ready, redis]) {
    assert.equal(probe.metrics_path, '/probe');
    assert.equal(probe.authorization, undefined);
    assert.deepEqual(probe.params.module, [probe === ready ? 'http_2xx' : 'tcp_connect']);
    assert.deepEqual(probe.relabel_configs, [
      { source_labels: ['__address__'], target_label: '__param_target' },
      { source_labels: ['__param_target'], target_label: 'instance' },
      { target_label: '__address__', replacement: 'blackbox-exporter:9115' },
    ]);
  }
  for (const { targets } of ready.static_configs) assert.match(targets[0], /^https:\/\/[^/]+\/api\/ready$/);
  for (const { targets } of redis.static_configs) assert.match(targets[0], /^[^/]+:6379$/);
});

test('alert coverage includes failure ratios, saturation, all outboxes and missing workers', () => {
  const required = {
    ReadyFailed: ['probe_success', 'up'],
    MetricsUnavailable: ['up'],
    Http5xxHigh: ['nekotribe_http_requests_total'],
    HttpP95High: ['nekotribe_http_request_duration_seconds_bucket'],
    OraclePoolSaturated: ['nekotribe_oracle_pool_connections'],
    RedisUnavailable: ['probe_success', 'up', 'nekotribe_redis_operations_total'],
    AiFailureHigh: ['nekotribe_ai_requests_total', 'nekotribe_ai_quota_rejections_total'],
    ExportFailures: ['export_jobs_failed_total'],
    ExportPending: ['export_jobs_pending'],
    IndexDeadLetters: ['knowledge_index_outbox_dead_total'],
    IndexSyncLag: ['knowledge_index_sync_lag_ms'],
    PushBacklog: ['push_delivery_outbox_backlog'],
    PushDeadLetters: ['push_delivery_dead_total'],
    PushGoneSpike: ['push_delivery_gone_cleaned_total'],
    WorkerHeartbeatLost: ['worker_heartbeat_timestamp_seconds', 'up'],
    MediaDeleteBacklog: ['media_delete_outbox_backlog'],
  };
  assert.equal(groups.length, 1);
  assert.equal(groups[0].name, 'nekotribe');
  const rules = groups[0].rules;
  assert.equal(rules.length, Object.keys(required).length);
  for (const [name, names] of Object.entries(required)) {
    const rule = rules.find(item => item.alert === 'Neko' + name);
    assert.ok(rule, name);
    assert.match(rule.for, /^[1-9]\d*[smh]$/);
    assert.match(rule.labels.severity, /^(critical|warning)$/);
    assert.ok(rule.annotations.summary.includes('$labels.backend'));
    assert.deepEqual(metrics(rule.expr), new Set(names), name);
  }
  const expr = name => rules.find(rule => rule.alert === 'Neko' + name).expr;
  assert.match(expr('ReadyFailed'), /job="nekotribe-ready".*== 0/);
  assert.match(expr('Http5xxHigh'), /status=~"5\.\."[\s\S]*\/[\s\S]*> 0\.01\s*$/);
  assert.match(expr('HttpP95High'), /histogram_quantile\(0\.95, sum by \(backend, le\)/);
  assert.match(expr('OraclePoolSaturated'), /state="idle"[\s\S]*state="in_use"/);
  assert.match(expr('RedisUnavailable'), /result="degraded"/);
  assert.match(expr('AiFailureHigh'), /result="failure"/);
  assert.match(expr('PushGoneSpike'), /increase\(push_delivery_gone_cleaned_total.*>= 10/);
  assert.match(expr('IndexDeadLetters'), /max by \(backend\) \(knowledge_index_outbox_dead_total/);
  assert.match(expr('WorkerHeartbeatLost'), /time\(\) - worker_heartbeat_timestamp_seconds[\s\S]*unless/);
});

test('Grafana uses all and only contracted metrics with a backend filter on every vector', () => {
  assert.ok(dashboard.uid && dashboard.title && dashboard.schemaVersion);
  const [source, backend] = dashboard.templating.list;
  assert.equal(source.query, 'prometheus');
  assert.equal(backend.name, 'backend');
  assert.deepEqual(backend.query.split(','), backends);
  assert.equal(backend.allValue, backends.join('|'));
  const names = new Set();
  const ids = new Set();
  for (const panel of dashboard.panels) {
    assert.ok(panel.id && !ids.has(panel.id) && panel.title && panel.type === 'timeseries');
    ids.add(panel.id);
    assert.ok(panel.gridPos.w > 0 && panel.gridPos.h > 0);
    assert.equal(panel.datasource.uid, '$' + '{' + source.name + '}');
    assert.ok(panel.targets.length > 0);
    assert.equal(new Set(panel.targets.map(target => target.refId)).size, panel.targets.length);
    for (const target of panel.targets) {
      assert.ok(target.refId && target.legendFormat.includes('{{backend}}'));
      for (const name of metrics(target.expr, true)) names.add(name);
    }
  }
  assert.deepEqual(names, expected);
});

test('reject spelling drift, unscoped series and invalid expression delimiters', () => {
  for (const expr of ['export_jobs_fail_total{job="nekotribe"}', 'up{job="nekotribe"} + phantom',
    'up{job="nekotribe"} + ghost{job="nekotribe"}', 'rate(up{job="nekotribe"}[1m]']) {
    assert.throws(() => metrics(expr), assert.AssertionError);
  }
});
