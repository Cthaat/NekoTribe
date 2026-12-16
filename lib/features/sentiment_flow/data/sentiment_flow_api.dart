// SentimentFlow 情感分析集成数据层与 API 客户端。
// 负责封装后端配置查询与代理转发端点（预测、模型列表、激活模型读写、统计概览），
// 并在反序列化层兼容多版本服务返回的字段命名差异与概率/评分格式。
import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/utils/json_utils.dart';

/// SentimentFlow 服务端集成配置。
/// 描述功能总开关、上游推理服务地址是否就绪、代理前缀、默认/可选模型列表及请求超时时间。
class V2SentimentFlowConfig {
  V2SentimentFlowConfig({
    required this.enabled,
    required this.baseUrl,
    required this.baseUrlConfigured,
    required this.proxyBasePath,
    required this.defaultModel,
    required this.availableModels,
    required this.timeoutMs,
  });

  final bool enabled;
  final String baseUrl;
  final bool baseUrlConfigured;
  final String proxyBasePath;
  final String defaultModel;
  final List<String> availableModels;
  final int timeoutMs;

  /// 从服务端配置 JSON 构造实例，同时兼容 snake_case 与 camelCase 字段名。
  factory V2SentimentFlowConfig.fromJson(Map<String, dynamic> json) {
    final baseUrl = toStr(json['base_url'] ?? json['baseUrl']);
    return V2SentimentFlowConfig(
      enabled: toBool(json['enabled']),
      baseUrl: baseUrl,
      // 当服务端未显式下发配置就绪标志时，以 baseUrl 非空作为回退判定依据。
      baseUrlConfigured:
          json['baseUrlConfigured'] == null &&
              json['base_url_configured'] == null
          ? baseUrl.isNotEmpty
          : toBool(json['baseUrlConfigured'] ?? json['base_url_configured']),
      proxyBasePath: toStr(
        json['proxyBasePath'] ?? json['proxy_base_path'],
        defaultValue: '/api/v2/integrations/sentiment-flow',
      ),
      defaultModel: toStr(json['default_model'] ?? json['defaultModel']),
      availableModels: toList(
        json['available_models'] ?? json['availableModels'],
        (e) => toStr(e),
      ),
      timeoutMs: toInt(json['timeout_ms'] ?? json['timeoutMs']) ?? 30000,
    );
  }
}

/// Top-K 候选情感分类条目，包含类别标签及对应概率/分值。
class V2SentimentTopKItem {
  V2SentimentTopKItem({required this.label, required this.score});

  final String label;
  final double score;

  factory V2SentimentTopKItem.fromJson(Map<String, dynamic> json) {
    return V2SentimentTopKItem(
      label: toStr(json['label']),
      score: toDouble(json['score']) ?? 0,
    );
  }
}

/// 单次情感预测结果的标准化领域模型。
/// 聚合主标签、置信度、模型元信息、推理耗时、全类别概率分布、Top-K 候选及扩展元数据。
class V2SentimentPrediction {
  V2SentimentPrediction({
    required this.label,
    required this.score,
    required this.confidence,
    this.requestId,
    this.modelId,
    this.modelName,
    this.modelVersion,
    this.inputLanguage,
    this.inputLength,
    this.timingMs,
    this.createdAt,
    this.probabilities,
    this.topK,
    this.metadata,
  });

  final String label;
  final double score;
  final double confidence;
  final String? requestId;
  final String? modelId;
  final String? modelName;
  final String? modelVersion;
  final String? inputLanguage;
  final int? inputLength;
  final int? timingMs;
  final String? createdAt;
  final Map<String, double>? probabilities;
  final List<V2SentimentTopKItem>? topK;
  final Map<String, dynamic>? metadata;

  /// 解析预测响应 JSON。
  /// 兼容两种负载形态：核心字段嵌套在 `prediction` 子对象内，或直接平铺在响应顶层。
  factory V2SentimentPrediction.fromJson(Map<String, dynamic> json) {
    final rawPrediction = json['prediction'];
    final prediction = json['prediction'] is Map<String, dynamic>
        ? json['prediction'] as Map<String, dynamic>
        : json;
    final model = json['model'] is Map<String, dynamic>
        ? json['model'] as Map<String, dynamic>
        : const <String, dynamic>{};
    final input = json['input'] is Map<String, dynamic>
        ? json['input'] as Map<String, dynamic>
        : const <String, dynamic>{};
    final probabilities = _probabilitiesFromJson(
      prediction['probabilities'] ?? json['probabilities'],
    );
    final rawScore = toDouble(prediction['score'] ?? json['score']);
    final label = _labelFromJson(
      prediction: prediction,
      rawPrediction: rawPrediction,
      rawScore: rawScore,
    );
    // 置信度按优先级回退：显式 confidence -> 主标签对应概率 -> 钳制到 [0, 1] 的原始分值 -> 0。
    final confidence =
        toDouble(prediction['confidence'] ?? json['confidence']) ??
        (label.isEmpty ? null : probabilities?[label]) ??
        rawScore?.clamp(0, 1).toDouble() ??
        0;
    // 主分值优先采用归一化概率分，缺失时回退为已推导出的置信度。
    final score =
        _scoreFromJson(
          label: label,
          rawScore: rawScore,
          probabilities: probabilities,
        ) ??
        confidence;
    return V2SentimentPrediction(
      label: label,
      score: score,
      confidence: confidence,
      requestId: toStrOrNull(json['request_id'] ?? json['requestId']),
      modelId: toStrOrNull(
        model['id'] ??
            model['model_id'] ??
            json['model_id'] ??
            json['modelName'],
      ),
      modelName: toStrOrNull(
        model['name'] ?? json['model_name'] ?? json['modelName'],
      ),
      modelVersion: toStrOrNull(model['version']),
      inputLanguage: toStrOrNull(input['language']),
      inputLength: toInt(input['length']) ?? toStrOrNull(json['text'])?.length,
      timingMs: toInt(json['timing_ms'] ?? json['timingMs']),
      createdAt: toStrOrNull(json['created_at'] ?? json['createdAt']),
      probabilities: probabilities,
      topK: _topKFromJson(
        prediction['top_k'] ??
            prediction['topK'] ??
            json['top_k'] ??
            json['topK'],
        probabilities,
      ),
      metadata: _metadataFromJson(json),
    );
  }

  /// 将类别概率字段统一解析为 `标签 -> 概率` 映射。
  /// 若上游返回按 0..5 档位顺序排列的数组，则通过 `_scoreLabel` 还原各档位标签名。
  static Map<String, double>? _probabilitiesFromJson(Object? value) {
    if (value is List) {
      return {
        for (var i = 0; i < value.length; i++)
          _scoreLabel(i): toDouble(value[i]) ?? 0,
      };
    }
    if (value is! Map) return null;
    return value.map(
      (key, item) => MapEntry(key.toString(), toDouble(item) ?? 0),
    );
  }

  /// 按优先级推导主情感标签：显式标签字段 -> 非纯数字的原始预测字符串 -> 数值分值映射标签。
  static String _labelFromJson({
    required Map<String, dynamic> prediction,
    required Object? rawPrediction,
    required double? rawScore,
  }) {
    final explicit = toStr(
      prediction['label'] ?? prediction['sentiment'] ?? prediction['class'],
    );
    if (explicit.isNotEmpty) return explicit;
    final rawLabel = toStr(rawPrediction);
    if (rawLabel.isNotEmpty && double.tryParse(rawLabel) == null) {
      return rawLabel;
    }
    return _scoreLabel(toDouble(rawPrediction) ?? rawScore);
  }

  /// 提取归一化后的概率分值（仅在 `[0, 1]` 区间内采纳 `rawScore`，避免把 0~5 离散档位分误作概率）。
  static double? _scoreFromJson({
    required String label,
    required double? rawScore,
    required Map<String, double>? probabilities,
  }) {
    if (rawScore != null && rawScore >= 0 && rawScore <= 1) return rawScore;
    if (label.isNotEmpty &&
        probabilities != null &&
        probabilities.containsKey(label)) {
      return probabilities[label];
    }
    if (rawScore == null) return null;
    return null;
  }

  /// 解析 Top-K 候选列表；若服务端未显式返回且存在概率映射，则按概率降序自动派生。
  static List<V2SentimentTopKItem>? _topKFromJson(
    Object? value,
    Map<String, double>? probabilities,
  ) {
    final explicit = toList(
      value,
      (e) => V2SentimentTopKItem.fromJson(toMap(e)),
    ).where((item) => item.label.isNotEmpty).toList(growable: false);
    if (explicit.isNotEmpty) return explicit;
    if (probabilities == null || probabilities.isEmpty) return null;
    final entries = probabilities.entries.toList()
      ..sort((a, b) => b.value.compareTo(a.value));
    return entries
        .map((e) => V2SentimentTopKItem(label: e.key, score: e.value))
        .toList(growable: false);
  }

  /// 提取扩展元数据：优先使用 `metadata` 对象，否则兼容收集顶层常见辅助字段。
  static Map<String, dynamic>? _metadataFromJson(Map<String, dynamic> json) {
    if (json['metadata'] is Map<String, dynamic>) {
      return json['metadata'] as Map<String, dynamic>;
    }
    final metadata = <String, dynamic>{};
    for (final key in ['label_zh', 'reasoning', 'source']) {
      if (json[key] != null) metadata[key] = json[key];
    }
    return metadata.isEmpty ? null : metadata;
  }

  /// 将 0~5 整数情感分值（容忍浮点误差）映射为 6 档语义标签；越界或非整数值回退为 `score_<分值>`。
  static String _scoreLabel(num? score) {
    const labels = [
      'extremely_negative',
      'clearly_negative',
      'slightly_negative',
      'neutral',
      'slightly_positive',
      'extremely_positive',
    ];
    if (score == null) return '';
    final index = score.round();
    if ((score - index).abs() < 0.000001 &&
        index >= 0 &&
        index < labels.length) {
      return labels[index];
    }
    return 'score_$score';
  }
}

/// SentimentFlow 模型仓库中的单个模型版本信息（含训练评估指标与激活状态）。
class V2SentimentModelItem {
  V2SentimentModelItem({
    required this.modelId,
    required this.name,
    required this.version,
    required this.type,
    this.path,
    this.sizeMb,
    this.bestF1,
    this.bestMae,
    this.bestQwk,
    this.bestEpoch,
    required this.isActive,
    required this.createdAt,
  });

  final String modelId;
  final String name;
  final String version;
  final String type;
  final String? path;
  final double? sizeMb;
  final double? bestF1;
  final double? bestMae;
  final double? bestQwk;
  final int? bestEpoch;
  final bool isActive;
  final String createdAt;

  factory V2SentimentModelItem.fromJson(Map<String, dynamic> json) {
    return V2SentimentModelItem(
      modelId: toStr(json['model_id'] ?? json['id'] ?? json['name']),
      name: toStr(json['name'] ?? json['model_id']),
      version: toStr(json['version']),
      type: toStr(json['type'] ?? json['model_type']),
      path: toStrOrNull(json['path']),
      sizeMb: toDouble(json['size_mb'] ?? json['sizeMb']),
      bestF1: toDouble(json['best_f1'] ?? json['bestF1']),
      bestMae: toDouble(json['best_mae'] ?? json['bestMae']),
      bestQwk: toDouble(json['best_qwk'] ?? json['bestQwk']),
      bestEpoch: toInt(json['best_epoch'] ?? json['bestEpoch']),
      isActive: toBool(json['is_active'] ?? json['isActive']),
      createdAt: toStr(json['created_at'] ?? json['createdAt']),
    );
  }
}

/// 模型列表分页/集合响应模型，兼容对象包裹（`items`/`models`）及顶层数组两种返回形式。
class V2SentimentModelsData {
  V2SentimentModelsData({required this.items, required this.total});

  final List<V2SentimentModelItem> items;
  final int total;

  factory V2SentimentModelsData.fromJson(Object? data) {
    final map = data is Map<String, dynamic> ? data : const <String, dynamic>{};
    final rawItems = map.isNotEmpty ? (map['items'] ?? map['models']) : data;
    final items = toList(
      rawItems,
      (e) => V2SentimentModelItem.fromJson(toMap(e)),
    );
    return V2SentimentModelsData(
      items: items,
      total: toInt(map['total']) ?? items.length,
    );
  }
}

/// 当前线上激活的情感分析模型摘要信息。
class V2SentimentActiveModel {
  V2SentimentActiveModel({
    required this.modelId,
    required this.name,
    required this.version,
    required this.activatedAt,
  });

  final String modelId;
  final String name;
  final String version;
  final String activatedAt;

  factory V2SentimentActiveModel.fromJson(Map<String, dynamic> json) {
    return V2SentimentActiveModel(
      modelId: toStr(json['model_id'] ?? json['id']),
      name: toStr(json['name'] ?? json['model_id']),
      version: toStr(json['version']),
      activatedAt: toStr(json['activated_at'] ?? json['activatedAt']),
    );
  }
}

/// 情感分析服务运行统计概览（累计预测数、训练任务数及当前激活模型）。
class V2SentimentStatsOverview {
  V2SentimentStatsOverview({
    required this.totalPredictions,
    required this.totalTrainingJobs,
    this.activeModel,
  });

  final int totalPredictions;
  final int totalTrainingJobs;
  final V2SentimentActiveModel? activeModel;

  factory V2SentimentStatsOverview.fromJson(Map<String, dynamic> json) {
    final activeModel = json['active_model'] ?? json['activeModel'];
    return V2SentimentStatsOverview(
      totalPredictions: toInt(json['total_predictions']) ?? 0,
      totalTrainingJobs: toInt(json['total_training_jobs']) ?? 0,
      activeModel: activeModel is Map<String, dynamic>
          ? V2SentimentActiveModel.fromJson(activeModel)
          : null,
    );
  }
}

/// SentimentFlow 后端代理接口客户端。
/// 通过 `ApiClient` 统一调用系统配置查询与 `/predict`、`/models`、`/stats` 代理端点。
class SentimentFlowApi {
  SentimentFlowApi(this._client);

  final ApiClient _client;

  /// 获取服务端情感分析集成配置及可用模型清单。
  Future<V2SentimentFlowConfig> config() {
    return _client.requestData<V2SentimentFlowConfig>(
      ApiPaths.sentimentFlowConfig,
      decode: (data) => V2SentimentFlowConfig.fromJson(toMap(data)),
    );
  }

  /// 对指定文本执行情感预测，并按需携带模型标识、概率分布、扩展元数据与 Top-K 选项。
  Future<V2SentimentPrediction> predict({
    required String text,
    String? modelId,
    bool? returnProbabilities,
    bool? includeMetadata,
    int? topK,
  }) {
    // 从 modelId 推导底层架构类型（bert/lstm），用于兼容按模型族路由的推理接口。
    final model = _modelTypeFromId(modelId);
    return _client.requestData<V2SentimentPrediction>(
      '${ApiPaths.sentimentFlowProxy}/predict/',
      method: 'POST',
      data: {
        'text': text,
        if (model != null) 'model': model,
        if (modelId != null) 'model_id': modelId,
        if (returnProbabilities != null)
          'return_probabilities': returnProbabilities,
        if (includeMetadata != null) 'include_metadata': includeMetadata,
        if (topK != null) 'top_k': topK,
      },
      decode: (data) => V2SentimentPrediction.fromJson(toMap(data)),
    );
  }

  /// 根据模型 ID 关键字推断底层模型架构名称，未命中已知类型时返回 `null`。
  String? _modelTypeFromId(String? modelId) {
    final normalized = modelId?.toLowerCase() ?? '';
    if (normalized.contains('bert')) return 'bert';
    if (normalized.contains('lstm')) return 'lstm';
    return null;
  }

  /// 查询代理服务中登记的全部情感分析模型列表。
  Future<V2SentimentModelsData> listModels() {
    return _client.requestData<V2SentimentModelsData>(
      '${ApiPaths.sentimentFlowProxy}/models/',
      decode: V2SentimentModelsData.fromJson,
    );
  }

  /// 查询当前处于激活状态的默认推理模型。
  Future<V2SentimentActiveModel> getActiveModel() {
    return _client.requestData<V2SentimentActiveModel>(
      '${ApiPaths.sentimentFlowProxy}/models/active',
      decode: (data) => V2SentimentActiveModel.fromJson(toMap(data)),
    );
  }

  /// 将指定 `modelId` 切换为全局激活模型。
  Future<V2SentimentActiveModel> setActiveModel(String modelId) {
    return _client.requestData<V2SentimentActiveModel>(
      '${ApiPaths.sentimentFlowProxy}/models/active',
      method: 'PUT',
      data: {'model_id': modelId},
      decode: (data) => V2SentimentActiveModel.fromJson(toMap(data)),
    );
  }

  /// 获取情感分析服务的统计概览数据。
  Future<V2SentimentStatsOverview> statsOverview() {
    return _client.requestData<V2SentimentStatsOverview>(
      '${ApiPaths.sentimentFlowProxy}/stats/overview',
      decode: (data) => V2SentimentStatsOverview.fromJson(toMap(data)),
    );
  }
}
