// 审核工作台数据访问层：封装内容审核、举报工单、用户风控、申诉审批、
// 审核配置及 AI 运营状态等后端 v2 REST 接口。
// 上游由 `moderationApiProvider` 注入 `ModerationScreen` 与 `AiOperationsTab`，
// 下游通过 `ApiClient` 发起鉴权请求并将响应解码为审核领域模型。

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/network/api_response.dart';
import '../../../core/utils/json_utils.dart';
import '../domain/ai_operations_summary.dart';
import '../domain/moderation_models.dart';

/// 审核中心接口客户端，统一承载审核工作台各标签页的查询与处置写操作。
class ModerationApi {
  /// 使用已配置鉴权拦截器的 `ApiClient` 构造审核接口客户端。
  ModerationApi(this._client);

  final ApiClient _client;

  /// 拉取 AI 运营监控概览（推理后端、各用途模型状态、全局配额、向量索引与反馈统计）。
  Future<AiOpsSummary> aiOperations() => _client.requestData(
    ApiPaths.moderationAiOperations,
    decode: parseAiOpsSummary,
  );

  /// 获取审核概览页统计指标（待审/通过/拒绝/标记数、今日处理量、均耗时、未结举报与申诉通过率）。
  Future<V2ModerationStats> stats() {
    return _client.requestData<V2ModerationStats>(
      ApiPaths.moderationStats,
      decode: (data) => V2ModerationStats.fromJson(toMap(data)),
    );
  }

  /// 分页查询内容审核队列，支持按状态、优先级、举报原因、关键词、时间范围与排序过滤。
  ///
  /// 固定携带 `sentiment_signal=1` 以请求服务端附带情绪识别信号供审核员参考。
  Future<PagedResult<V2ModerationContentItem>> content({
    String status = 'pending',
    String? priority,
    String? reason,
    String? keyword,
    String? dateRange,
    String? sort,
    int page = 1,
    int size = 20,
  }) {
    // 默认请求附带情绪信号字段，仅透传非空的可选筛选条件以避免覆盖服务端默认行为。
    final query = <String, dynamic>{
      'status': status,
      'page': page,
      'page_size': size,
      'sentiment_signal': 1,
    };
    if (priority != null) query['priority'] = priority;
    if (reason != null) query['reason'] = reason;
    if (keyword != null) query['q'] = keyword;
    if (dateRange != null) query['date_range'] = dateRange;
    if (sort != null) query['sort'] = sort;
    return _client.requestPaged<V2ModerationContentItem>(
      ApiPaths.moderationContent,
      query: query,
      decodeItem: (item) => V2ModerationContentItem.fromJson(toMap(item)),
    );
  }

  /// 对单条帖子执行审核处置或认领操作（如 `approve`、`reject`、`claim`、`release`），可选附带备注。
  Future<void> resolveContent({
    required int postId,
    required String action,
    String? note,
  }) async {
    await _client.request<void>(
      '${ApiPaths.moderationContent}/$postId/actions',
      method: 'POST',
      data: {'action': action, if (note != null) 'note': note},
      decode: (_) {},
    );
  }

  /// 对多条帖子批量执行审核动作，返回服务端实际处理的条目数量。
  ///
  /// 若返回的 `processed_count` 非整数或越出 `1..postIds.length` 合法范围，
  /// 则抛出 `FormatException`，防止异常响应在界面中被误判为批量成功。
  Future<int> bulkAction({
    required List<int> postIds,
    required String action,
    String? note,
  }) async {
    return _client.requestData<int>(
      ApiPaths.moderationContentBulkActions,
      method: 'POST',
      data: {
        'post_ids': postIds,
        'action': action,
        if (note != null) 'note': note,
      },
      decode: (value) {
        // 校验服务端处理计数处于 [1, postIds.length] 合法区间，拦截结构异常或零处理脏响应。
        final count = toMap(value)['processed_count'];
        if (count is! int || count < 1 || count > postIds.length) {
          throw const FormatException('Invalid moderation result');
        }
        return count;
      },
    );
  }

  /// 分页查询举报工单列表，可按工单状态 `status` 与优先级 `priority` 筛选。
  Future<PagedResult<V2ModerationReport>> reports({
    String? status,
    String? priority,
    int page = 1,
    int size = 20,
  }) {
    final query = <String, dynamic>{'page': page, 'page_size': size};
    if (status != null) query['status'] = status;
    if (priority != null) query['priority'] = priority;
    return _client.requestPaged<V2ModerationReport>(
      ApiPaths.moderationReports,
      query: query,
      decodeItem: (item) => V2ModerationReport.fromJson(toMap(item)),
    );
  }

  /// 更新单条举报工单状态（如 `resolved`、`dismissed` 或重开为 `pending`），可选附带结案说明。
  Future<void> updateReport({
    required int reportId,
    required String status,
    String? resolutionNote,
  }) async {
    await _client.request<void>(
      '${ApiPaths.moderationReports}/$reportId',
      method: 'PATCH',
      data: {
        'status': status,
        if (resolutionNote != null) 'resolution_note': resolutionNote,
      },
      decode: (_) {},
    );
  }

  /// 分页查询审核管理视角下的用户列表，支持按状态、排序维度与关键词检索。
  Future<PagedResult<V2ModerationUserItem>> users({
    String? status,
    String? sort,
    int page = 1,
    int size = 20,
    String? keyword,
  }) {
    final query = <String, dynamic>{'page': page, 'page_size': size};
    if (status != null) query['status'] = status;
    if (keyword != null) query['q'] = keyword;
    if (sort != null) query['sort'] = sort;
    return _client.requestPaged<V2ModerationUserItem>(
      ApiPaths.moderationUsers,
      query: query,
      decodeItem: (item) => V2ModerationUserItem.fromJson(toMap(item)),
    );
  }

  /// 对指定用户执行风控或管理动作（`ban`/`unban`/`mute`/`unmute`/`note`）。
  ///
  /// 仅提交调用方显式提供的 `reason`、`durationHours`（小时）与 `note` 字段。
  Future<void> restrictUser({
    required int userId,
    required String action,
    String? reason,
    int? durationHours,
    String? note,
  }) async {
    await _client.request<void>(
      '${ApiPaths.moderationUsers}/$userId/actions',
      method: 'POST',
      data: {
        'action': action,
        if (reason != null) 'reason': reason,
        if (durationHours != null) 'duration_hours': durationHours,
        if (note != null) 'note': note,
      },
      decode: (_) {},
    );
  }

  /// 分页查询用户申诉列表，支持按申诉状态 `status` 过滤。
  Future<PagedResult<V2ModerationAppeal>> appeals({
    String? status,
    int page = 1,
    int size = 20,
  }) {
    final query = <String, dynamic>{'page': page, 'page_size': size};
    if (status != null) query['status'] = status;
    return _client.requestPaged<V2ModerationAppeal>(
      ApiPaths.moderationAppeals,
      query: query,
      decodeItem: (item) => V2ModerationAppeal.fromJson(toMap(item)),
    );
  }

  /// 审批单条申诉记录，提交目标状态 `appeal_status` 及可选的管理员答复 `admin_response`。
  Future<void> updateAppeal({
    required int appealId,
    required String status,
    String? response,
  }) async {
    await _client.request<void>(
      '${ApiPaths.moderationAppeals}/$appealId',
      method: 'PATCH',
      data: {
        'appeal_status': status,
        if (response != null) 'admin_response': response,
      },
      decode: (_) {},
    );
  }

  /// 获取全量审核策略配置项列表。
  Future<List<V2ModerationSetting>> settings() {
    return _client.requestList<V2ModerationSetting>(
      ApiPaths.moderationSettings,
      decodeItem: (item) => V2ModerationSetting.fromJson(toMap(item)),
    );
  }

  /// 提交差异修改后的审核策略配置载荷，并返回服务端落库后的最新全量配置列表。
  Future<List<V2ModerationSetting>> updateSettings(Map<String, dynamic> body) {
    return _client.requestList<V2ModerationSetting>(
      ApiPaths.moderationSettings,
      method: 'PATCH',
      data: body,
      decodeItem: (item) => V2ModerationSetting.fromJson(toMap(item)),
    );
  }
}
