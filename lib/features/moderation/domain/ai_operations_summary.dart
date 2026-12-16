// AI 运营状态领域模型与解析器：定义审核端 AI 运维概览的只读 Record 类型，
// 并将后端返回的分项模型状态、配额窗口、检索索引与多条反馈统计聚合为页面视图模型。
// 上游由 `ModerationApi.aiOperations` 调用 `parseAiOpsSummary`，下游供 `AiOperationsTab` 消费。

import '../../../core/utils/json_utils.dart';

/// 单个 AI 能力通道的模型运行状态快照。
///
/// 包含用途标识 `purpose`、当前运行态 `state` 及可选的模型名称 `model` 与版本 `version`。
typedef AiModelStatus = ({
  String purpose,
  String state,
  String? model,
  String? version,
});

/// AI 运营总览快照，汇总推理后端、配置修订版、模型列表、全局配额、索引状态及人工反馈总计。
typedef AiOpsSummary = ({
  String backend,
  int? revision,
  List<AiModelStatus> models,
  int? quotaUsed,
  int? quotaLimit,
  int windowSeconds,
  int? indexPoints,
  String? indexPhase,
  int helpful,
  int incorrect,
  int insufficient,
});

/// 将审核 AI 运营接口的原始 JSON 响应解析为 `AiOpsSummary`。
///
/// 会将后端按维度拆分返回的 `feedback` 列表累加为三类反馈总计，
/// 并对 `models` 生成定长列表以保证视图层只读语义。
AiOpsSummary parseAiOpsSummary(Object? raw) {
  final result = toMap(raw);
  final quota = toMap(result['global_quota']);
  final index = toMap(result['index']);
  // 提取各 AI 用途对应的模型运行状态，转换为不可扩容列表供展示。
  final models = (result['models'] as List<Object?>)
      .map(toMap)
      .map(
        (row) => (
          purpose: row['purpose'] as String,
          state: row['state'] as String,
          model: row['model_id'] as String?,
          version: row['model_version'] as String?,
        ),
      )
      .toList(growable: false);
  // 聚合多条分项反馈统计，得到全局「有帮助 / 不准确 / 信息不足」总次数。
  var helpful = 0, incorrect = 0, insufficient = 0;
  for (final row in (result['feedback'] as List<Object?>).map(toMap)) {
    helpful += row['helpful'] as int;
    incorrect += row['incorrect'] as int;
    insufficient += row['insufficient'] as int;
  }
  return (
    backend: result['backend'] as String,
    revision: result['model_config_revision'] as int?,
    models: models,
    quotaUsed: quota['used_units'] as int?,
    quotaLimit: quota['limit_units'] as int?,
    windowSeconds: quota['window_seconds'] as int,
    indexPoints: index['point_count'] as int?,
    indexPhase: index['phase'] as String?,
    helpful: helpful,
    incorrect: incorrect,
    insufficient: insufficient,
  );
}
