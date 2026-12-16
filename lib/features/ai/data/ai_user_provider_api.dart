// 用户自定义个人 AI 服务提供商（BYOK）配置接口与响应校验器。
// 支持查询可用预设与当前个人连接状态、保存模型与 API Key、测试连接及移除配置，
// 并在客户端前后置严格校验模型名格式、ASCII 密钥字符集、安全 `base_url` 与服务端回执一致性。

import 'package:dio/dio.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';

/// 个人 AI 连接支持的预设通道标识。
enum AiProviderPresetId {
  defaultService('default'),
  provided('provided');

  const AiProviderPresetId(this.id);

  /// 与后端协议对应的预设字符串 ID。
  final String id;

  /// 将后端字符串值解析为 `AiProviderPresetId`，未知值返回 `null`。
  static AiProviderPresetId? parse(Object? value) => switch (value) {
    'default' => defaultService,
    'provided' => provided,
    _ => null,
  };
}

/// 服务端下发的单个 AI 通道预设定义（标识与基准接口 URL）。
typedef AiProviderPreset = ({AiProviderPresetId id, String baseUrl});

/// 用户已保存的个人 AI 连接配置快照（不含明文密钥，仅含配置与重连状态）。
typedef AiUserProviderConfig = ({
  AiProviderPresetId preset,
  String model,
  bool enabled,
  bool keyConfigured,
  int revision,
  bool reconnectRequired,
});

/// 个人 AI 设置页面所需的完整聚合响应（是否开放配置、预设清单与当前个人配置）。
typedef AiUserProviderSettings = ({
  bool setupAvailable,
  List<AiProviderPreset> presets,
  AiUserProviderConfig? config,
});

/// 用户个人 AI 服务商配置的 API 客户端。
class AiUserProviderApi {
  AiUserProviderApi(this._client);

  final ApiClient _client;

  // 允许字母数字开头、最长 128 字符的模型标识（支持 `.` `_` `:` `/` `-`）。
  static final _model = RegExp(r'^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$');

  /// 校验模型标识是否完全匹配允许字符集与长度限制。
  static bool validModel(String model) => _model.stringMatch(model) == model;

  /// 校验 API Key 非空、不超过 512 字符且仅含可打印非空白 ASCII（`0x21..0x7e`）。
  static bool validKey(String key) =>
      key.isNotEmpty &&
      key.length <= 512 &&
      key.codeUnits.every(
        (character) => character >= 0x21 && character <= 0x7e,
      );

  /// 获取当前登录用户的个人 AI 配置状态与服务端可用预设列表。
  Future<AiUserProviderSettings> getSettings(CancelToken cancel) =>
      _client.requestData(
        ApiPaths.usersMeAiProvider,
        cancelToken: cancel,
        decode: _readSettings,
      );

  /// 创建或更新个人 AI 连接配置，并核对服务端回执是否与提交参数完全一致。
  ///
  /// 提交前会校验 `model` 及可选 `apiKey`（留空表示保留服务端已存密钥）；
  /// 若返回的 `config` 缺失、未标记 `keyConfigured` 或字段不匹配则抛出 `FormatException`。
  Future<AiUserProviderSettings> saveSettings({
    required AiProviderPresetId preset,
    required String model,
    required bool enabled,
    required CancelToken cancel,
    String? apiKey,
  }) async {
    if (!validModel(model) || (apiKey != null && !validKey(apiKey))) {
      throw const FormatException('Invalid personal AI connection');
    }
    final settings = await _client.requestData(
      ApiPaths.usersMeAiProvider,
      method: 'PUT',
      data: {
        'preset': preset.id,
        'model': model,
        'enabled': enabled,
        if (apiKey != null) 'api_key': apiKey,
      },
      cancelToken: cancel,
      decode: _readSettings,
    );
    // 二次校验保存后的权威配置，确保服务端确实应用了目标预设、模型与启用状态。
    final config = settings.config;
    if (config == null ||
        !config.keyConfigured ||
        config.preset != preset ||
        config.model != model ||
        config.enabled != enabled) {
      throw const FormatException('Invalid personal AI connection receipt');
    }
    return settings;
  }

  /// 向服务端发起当前个人 AI 配置的连通性探测，要求回执严格仅包含 `verified: true`。
  Future<void> testConnection(CancelToken cancel) async {
    await _client.request<void>(
      '${ApiPaths.usersMeAiProvider}/test',
      method: 'POST',
      cancelToken: cancel,
      decode: (data) {
        if (data is! Map<String, dynamic> ||
            data.length != 1 ||
            data['verified'] != true) {
          throw const FormatException('Invalid personal AI test receipt');
        }
      },
    );
  }

  /// 移除当前用户的个人 AI 连接配置与存储密钥，要求服务端返回空数据回执。
  Future<void> removeConnection(CancelToken cancel) async {
    await _client.request<void>(
      ApiPaths.usersMeAiProvider,
      method: 'DELETE',
      cancelToken: cancel,
      decode: (data) {
        if (data != null) {
          throw const FormatException('Invalid personal AI removal receipt');
        }
      },
    );
  }
}

/// 严格解析个人 AI 设置响应：限定 3 个顶层字段、1~2 个不重复预设且必须包含 `default` 预设。
AiUserProviderSettings _readSettings(Object? raw) {
  const invalid = FormatException('Invalid personal AI settings');
  if (raw is! Map<String, dynamic> ||
      raw.length != 3 ||
      !raw.containsKey('config')) {
    throw invalid;
  }
  final available = raw['setup_available'];
  final rows = raw['presets'];
  if (available is! bool || rows is! List || rows.isEmpty || rows.length > 2) {
    throw invalid;
  }
  final presets = <AiProviderPreset>[];
  final ids = <AiProviderPresetId>{};
  for (final row in rows) {
    if (row is! Map<String, dynamic> || row.length != 2) throw invalid;
    final id = AiProviderPresetId.parse(row['id']);
    final baseUrl = row['base_url'];
    if (id == null ||
        !ids.add(id) ||
        baseUrl is! String ||
        !_validBaseUrl(baseUrl)) {
      throw invalid;
    }
    presets.add((id: id, baseUrl: baseUrl));
  }
  // 协议约定必须至少存在默认服务预设作为兜底选项。
  if (!ids.contains(AiProviderPresetId.defaultService)) throw invalid;
  return (
    setupAvailable: available,
    presets: List.unmodifiable(presets),
    config: _readConfig(raw['config']),
  );
}

/// 校验预设的 `base_url`：限制长度 <= 500、无空白/控制字符，且为不含凭证/查询串/锚点的 HTTP(S) URL。
bool _validBaseUrl(String value) {
  if (value.length > 500 || RegExp(r'[\s\x00-\x1f\x7f]').hasMatch(value)) {
    return false;
  }
  final url = Uri.tryParse(value);
  return url != null &&
      (url.scheme == 'https' || url.scheme == 'http') &&
      url.host.isNotEmpty &&
      !url.authority.contains('@') &&
      !url.hasQuery &&
      !url.hasFragment;
}

/// 解析可选的个人 AI 连接配置对象，严格校验 6 个字段类型、模型格式与修订号范围。
AiUserProviderConfig? _readConfig(Object? raw) {
  if (raw == null) return null;
  const invalid = FormatException('Invalid personal AI configuration');
  if (raw is! Map<String, dynamic> || raw.length != 6) throw invalid;
  final preset = AiProviderPresetId.parse(raw['preset']);
  final model = raw['model'];
  final enabled = raw['enabled'];
  final keyConfigured = raw['key_configured'];
  final revision = raw['revision'];
  final reconnect = raw['reconnect_required'];
  if (preset == null ||
      model is! String ||
      !AiUserProviderApi.validModel(model) ||
      enabled is! bool ||
      keyConfigured is! bool ||
      reconnect is! bool ||
      revision is! int ||
      revision < 1 ||
      revision > 999999999999999) {
    throw invalid;
  }
  return (
    preset: preset,
    model: model,
    enabled: enabled,
    keyConfigured: keyConfigured,
    revision: revision,
    reconnectRequired: reconnect,
  );
}
