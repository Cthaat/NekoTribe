// AI 审核建议模块的数据模型与 API 客户端。
// 负责审核目标归一化、多会话历史聚合与增量加载更早记录、旧版服务端前向翻页兼容、
// 审核建议流式生成、审核员反馈提交与回读校验，以及条款引用和来源定位字段的协议验证。

import 'ai_stream.dart';

import 'dart:convert';

import 'package:dio/dio.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/network/api_exception.dart';
import '../../../core/utils/json_utils.dart';
import 'ai_conversation_page.dart';
import 'ai_model_version.dart';

/// 审核建议指向的社区实体目标（类型 + ID）。
typedef ModerationAdviceTarget = ({String kind, int id});

/// 审核建议引用的社区条款编号与 64 位 SHA-256 版本哈希。
typedef ModerationRule = ({int id, String version});

/// 用于从审核建议弹窗跳转回原帖或评论的定位坐标。
typedef ModerationAdviceSource = ({int postId, int? groupId, int? commentId});

/// 单条 AI 审核建议的结构化评估内容。
typedef ModerationAdvice = ({
  String risk,
  String reason,
  String recommendation,
  ModerationAnalysisMode analysisMode,
  List<ModerationRule> rules,
  ModerationAdviceSource? source,
});

/// 审核建议历史列表中的单条助手消息记录。
typedef ModerationAdviceMessage = ({
  String id,
  String conversationId,
  int sequence,
  String createdAt,
  String? modelVersion,
  int? configRevision,
  ModerationAdvice? advice,
  ModerationRating? rating,
});

/// 聚合后的审核建议历史快照，涵盖主会话游标、按时间倒序的建议列表及各会话向更早翻页的游标。
typedef ModerationAdviceHistory = ({
  String? conversationId,
  int sequence,
  List<ModerationAdviceMessage> messages,
  Map<String, ModerationHistoryCursor> older,
  Map<String, int> latestSequences,
});

/// 单个历史会话继续加载更早消息所需的分页游标与兼容标记。
typedef ModerationHistoryCursor = ({int before, bool forwardOnly});
typedef _HistoryRow = ({int sequence, ModerationAdviceMessage? message});

/// 审核建议分析输入模态（仅文本或图文混合）。
enum ModerationAnalysisMode { textOnly, textAndImages }

/// 审核员对 AI 审核建议质量的反馈评级。
enum ModerationRating {
  helpful,
  incorrect,
  insufficient;

  /// 将后端枚举名称解析为 `ModerationRating`，未命中则返回 `null`。
  static ModerationRating? parse(Object? value) {
    for (final rating in values) {
      if (rating.name == value) return rating;
    }
    return null;
  }
}

// 后端协议允许的审核目标类型、风险分类与处置建议白名单。
const _targets = {'post', 'comment', 'group_post', 'group_post_comment'};
const _risks = {
  'none',
  'spam',
  'harassment',
  'hate',
  'violence',
  'adult',
  'misinformation',
  'copyright',
  'other',
};
const _recommendations = {'no_action', 'human_review', 'consider_removal'};
final _uuidPattern = RegExp(
  r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
);
final _versionPattern = RegExp(r'^[0-9a-f]{64}$');

// 校验并返回合法正整数 ID（1..999999999999999），非法值返回 `null`。
int? _sourceId(Object? value) =>
    value is num &&
        value >= 1 &&
        value <= 999999999999999 &&
        value == value.truncate()
    ? value.toInt()
    : null;

/// 构造并标准化审核建议目标。
///
/// 兼容旧入口传入的 `'group_comment'` 并归一化为 `'group_post_comment'`；
/// 若目标类型不在白名单或 `id` 超出合法范围则返回 `null`。
ModerationAdviceTarget? moderationAdviceTarget(String kind, int id) {
  final normalized = kind == 'group_comment' ? 'group_post_comment' : kind;
  return _targets.contains(normalized) && id > 0 && id <= 999999999999999
      ? (kind: normalized, id: id)
      : null;
}

// 校验 36 位小写 UUID v4 字符串。
String? _uuid(Object? value) =>
    value is String && value.length == 36 && _uuidPattern.hasMatch(value)
    ? value
    : null;

/// 解析并强校验助手消息中的 `moderation_advice` 载荷。
///
/// 若建议体为空或指向的 `target` 与当前查询目标不一致，视为已失效/无关并返回 `null`；
/// 若字段枚举、理由字节数、引用条款集合或版本哈希违反协议则抛出 `FormatException`。
ModerationAdvice? _parseAdvice(Object? raw, ModerationAdviceTarget target) {
  if (raw == null) return null;
  final advice = toMap(raw);
  final source = toMap(advice['target']);
  // 忽略目标不匹配的建议，避免跨目标脏数据展示到当前审核弹窗。
  if (source['kind'] != target.kind || source['id'] != target.id) return null;
  final risk = advice['risk'];
  final reason = advice['reason'];
  final recommendation = advice['recommendation'];
  final analysisMode = switch (advice['analysis_mode']) {
    null || 'text_only' => ModerationAnalysisMode.textOnly,
    'text_and_images' => ModerationAnalysisMode.textAndImages,
    _ => throw const FormatException('Invalid moderation analysis mode'),
  };
  final rules = advice['rules'];
  final ids = advice['rule_ids'];
  // 校验风险等级、建议动作、理由长度（UTF-8 <= 1200 字节）及 1..4 条不重复规则摘要。
  if (risk is! String ||
      !_risks.contains(risk) ||
      recommendation is! String ||
      !_recommendations.contains(recommendation) ||
      reason is! String ||
      reason.trim().isEmpty ||
      utf8.encode(reason).length > 1200 ||
      rules is! List ||
      rules.isEmpty ||
      rules.length > 4 ||
      ids is! List ||
      ids.length != rules.length ||
      ids.toSet().length != rules.length) {
    throw const FormatException('Invalid moderation advice');
  }
  // 逐条校验引用规则必须属于公开条款（`id` 1..8），且与 `rule_ids` 一一对应。
  final unseen = ids.toSet();
  final parsedRules = <ModerationRule>[];
  for (final rawRule in rules) {
    final rule = toMap(rawRule);
    final id = rule['id'], version = rule['version'];
    if (rule['kind'] != 'terms' ||
        id is! int ||
        id < 1 ||
        id > 8 ||
        !unseen.remove(id) ||
        version is! String ||
        version.length != 64 ||
        !_versionPattern.hasMatch(version)) {
      throw const FormatException('Invalid moderation rule');
    }
    parsedRules.add((id: id, version: version));
  }
  // 根据目标是否为群组内容/评论校验并组装原内容跳转坐标；字段不自洽时退化为不可跳转（`null`）。
  final postId = _sourceId(source['post_id']);
  final groupId = _sourceId(source['group_id']);
  final grouped =
      target.kind == 'group_post' || target.kind == 'group_post_comment';
  final comment =
      target.kind == 'comment' || target.kind == 'group_post_comment';
  final location =
      postId != null &&
          (comment || postId == target.id) &&
          (grouped ? groupId != null : source['group_id'] == null)
      ? (
          postId: postId,
          groupId: groupId,
          commentId: comment ? target.id : null,
        )
      : null;
  return (
    risk: risk,
    reason: reason,
    recommendation: recommendation,
    analysisMode: analysisMode,
    rules: parsedRules,
    source: location,
  );
}

/// AI 审核建议业务 API 客户端。
class AiModerationAdviceApi {
  AiModerationAdviceApi(this._client);
  final ApiClient _client;

  String _path(String id) =>
      '${ApiPaths.aiConversations}/${Uri.encodeComponent(id)}';

  // 与后端约定的审核会话标题格式，用于精确匹配同一目标下的所有历史会话。
  String _title(ModerationAdviceTarget target) =>
      'moderation:${target.kind}:${target.id}';

  /// 聚合拉取指定审核目标下的全部历史会话最新一页消息。
  ///
  /// 会自动翻页遍历目标关联的全部 `moderation` 会话，忽略并发期间已被删除（404）的会话，
  /// 并记录仍有更早消息的会话游标供 `older` 继续加载。
  Future<ModerationAdviceHistory> history(
    ModerationAdviceTarget target,
    CancelToken cancel,
  ) async {
    final messages = <ModerationAdviceMessage>[];
    final older = <String, ModerationHistoryCursor>{};
    final latestSequences = <String, int>{};
    String? after;
    do {
      final cursor = after;
      final page = await _client.requestData(
        ApiPaths.aiConversations,
        query: {
          'limit': 50,
          'purpose': 'moderation',
          'target_type': target.kind,
          'target_id': target.id,
          if (cursor != null) 'after_id': cursor,
        },
        cancelToken: cancel,
        decode: toMap,
      );
      final items = page['items'];
      if (items is! List || items.length > 50) {
        throw const FormatException('Invalid moderation conversation page');
      }
      final entries = items.map((raw) {
        final row = toMap(raw);
        final id = _uuid(row['conversation_id']);
        if (id == null) {
          throw const FormatException('Invalid moderation conversation');
        }
        return (id: id, row: row);
      }).toList();
      final next = validateAiConversationPage(
        entries.map((entry) => entry.id),
        cursor,
        page['next_cursor'],
      );
      for (final (:id, :row) in entries) {
        // 仅纳入用途、无群组绑定且标题严格匹配的审核会话，排除误匹配条目。
        if (row['purpose'] != 'moderation' ||
            row['group_id'] != null ||
            row['title'] != _title(target)) {
          continue;
        }
        try {
          final entry = await _readConversation(id, target, cancel);
          latestSequences[id] = entry.rows.lastOrNull?.sequence ?? 0;
          messages.addAll(_visibleMessages(entry.rows));
          // 若当前页已满 50 条且最小序号大于 1，说明该会话仍有更早历史可继续拉取。
          final before = entry.rows.firstOrNull?.sequence ?? 0;
          if (entry.rows.length == 50 && before > 1) {
            older[id] = (before: before, forwardOnly: entry.forwardOnly);
          }
        } on ApiException catch (error) {
          // 会话在列表拉取后若被其他审核员删除，跳过该 404 会话以免整体加载失败。
          if (!error.isNotFound) rethrow;
        }
      }
      after = next;
    } while (after != null);
    return _assembleHistory(latestSequences, messages, older);
  }

  /// 基于上一次历史快照中的 `older` 游标集合，为各个未读完的会话继续向更早翻页一页。
  Future<ModerationAdviceHistory> older(
    ModerationAdviceHistory previous,
    ModerationAdviceTarget target,
    CancelToken cancel,
  ) async {
    final messages = [...previous.messages];
    final older = <String, ModerationHistoryCursor>{};
    final latestSequences = {...previous.latestSequences};
    for (final MapEntry(key: id, value: cursor) in previous.older.entries) {
      try {
        final rows = cursor.forwardOnly
            ? await _readForwardPage(id, target, cancel, before: cursor.before)
            : await _readPage(id, target, cancel, before: cursor.before);
        final first = rows.firstOrNull?.sequence ?? 0;
        if (rows.length == 50 && first > 1) {
          older[id] = (before: first, forwardOnly: cursor.forwardOnly);
        }
        messages.addAll(_visibleMessages(rows));
      } on ApiException catch (error) {
        // 若某历史会话已不存在，移除其序列记录以便 `_assembleHistory` 一并剔除其旧消息。
        if (!error.isNotFound) rethrow;
        latestSequences.remove(id);
      }
    }
    return _assembleHistory(latestSequences, messages, older);
  }

  // 合并多会话消息、剔除已失效会话的数据并按时间（同时间戳按 ID）倒序排序。
  ModerationAdviceHistory _assembleHistory(
    Map<String, int> latestSequences,
    List<ModerationAdviceMessage> messages,
    Map<String, ModerationHistoryCursor> older,
  ) {
    final selected = latestSequences.entries.firstOrNull;
    final remaining =
        messages
            .where(
              (message) => latestSequences.containsKey(message.conversationId),
            )
            .toList()
          ..sort((a, b) {
            final order = b.createdAt.compareTo(a.createdAt);
            return order == 0 ? b.id.compareTo(a.id) : order;
          });
    return (
      conversationId: selected?.key,
      sequence: selected?.value ?? 0,
      messages: remaining,
      older: older,
      latestSequences: latestSequences,
    );
  }

  // 过滤出需要展示的助手消息（剔除仅占序号的非助手行）。
  Iterable<ModerationAdviceMessage> _visibleMessages(List<_HistoryRow> rows) =>
      rows.map((row) => row.message).whereType<ModerationAdviceMessage>();

  // 读取单个会话的最新一页消息，并自动探测服务端是否支持 `before_sequence` 反向翻页。
  Future<({List<_HistoryRow> rows, bool forwardOnly})> _readConversation(
    String id,
    ModerationAdviceTarget target,
    CancelToken cancel,
  ) async {
    final head = await _readPage(id, target, cancel, before: 10000000000);
    // Older servers may ignore before_sequence and return their first page.
    // 若传入极大上界仍返回满 50 条且首条序号为 1，判定为旧版仅支持前向翻页的服务端。
    final forwardOnly = head.length == 50 && head.first.sequence == 1;
    final rows = forwardOnly
        ? await _readForwardPage(id, target, cancel, initial: head)
        : head;
    return (rows: rows, forwardOnly: forwardOnly);
  }

  // 旧版服务端回退方案：从前向后按 `after_sequence` 滑动窗口读取，保留 `< before` 的最后 50 条。
  Future<List<_HistoryRow>> _readForwardPage(
    String id,
    ModerationAdviceTarget target,
    CancelToken cancel, {
    List<_HistoryRow> initial = const [],
    int before = 10000000000,
  }) async {
    final entries = [...initial];
    var after = entries.lastOrNull?.sequence ?? 0;
    while (!cancel.isCancelled) {
      final page = await _readPage(id, target, cancel, after: after);
      entries.addAll(page.where((row) => row.sequence < before));
      if (entries.length > 50) entries.removeRange(0, entries.length - 50);
      final last = page.lastOrNull?.sequence ?? after;
      if (page.length < 50 || last >= before) return entries;
      after = last;
    }
    throw cancel.cancelError!;
  }

  // 拉取单页原始消息并执行严格校验（UUID 唯一、归属会话、序号严格递增与边界约束），
  // 仅将 `assistant` 角色解析为可视的 `ModerationAdviceMessage`。
  Future<List<_HistoryRow>> _readPage(
    String id,
    ModerationAdviceTarget target,
    CancelToken cancel, {
    int after = 0,
    int? before,
    int limit = 50,
  }) async {
    final parsed = <_HistoryRow>[];
    var sequence = after;
    final rows = await _client.requestData<List<Object?>>(
      '${_path(id)}/messages',
      query: {
        if (before == null)
          'after_sequence': after
        else
          'before_sequence': before,
        'limit': limit,
      },
      cancelToken: cancel,
      decode: (raw) {
        if (raw is! List || raw.length > limit) {
          throw const FormatException('Invalid moderation history');
        }
        return raw.cast<Object?>();
      },
    );
    final ids = <String>{};
    for (final raw in rows) {
      final row = toMap(raw);
      final messageId = _uuid(row['message_id']);
      final next = row['sequence_no'], createdAt = row['created_at'];
      if (messageId == null ||
          !ids.add(messageId) ||
          row['conversation_id'] != id ||
          next is! int ||
          next <= sequence ||
          next > 9999999999 ||
          (before != null && next >= before) ||
          createdAt is! String) {
        throw const FormatException('Invalid moderation message');
      }
      sequence = next;
      ModerationAdviceMessage? message;
      if (row['role'] == 'assistant') {
        final advice = _parseAdvice(row['moderation_advice'], target);
        message = (
          id: messageId,
          conversationId: id,
          sequence: next,
          createdAt: createdAt,
          modelVersion: aiModelVersion(row['role'], row['model_version']),
          configRevision: aiReplyConfigRevision(
            row['role'],
            row['config_revision'],
          ),
          advice: advice,
          // 建议体本身无效/过期时不保留反馈评级，防止呈现孤立评分状态。
          rating: advice == null
              ? null
              : ModerationRating.parse(row['moderation_feedback']),
        );
      }
      parsed.add((sequence: sequence, message: message));
    }
    return parsed;
  }

  /// 删除指定的审核建议会话，要求服务端返回空回执。
  Future<void> remove(String id, CancelToken cancel) async {
    await _client.request<void>(
      _path(id),
      method: 'DELETE',
      cancelToken: cancel,
      decode: (data) {
        if (data != null) throw const FormatException('Invalid delete receipt');
      },
    );
  }

  /// 提交审核员对某条 AI 审核建议的评级反馈，并立刻回读该条消息以确认落库一致。
  ///
  /// 若回读结果与目标消息或评级不匹配（例如并发变更或已失效），返回 `null` 由调用方提示冲突。
  Future<ModerationAdviceMessage?> rate(
    ModerationAdviceMessage message,
    ModerationRating rating,
    ModerationAdviceTarget target,
    CancelToken cancel,
  ) async {
    await _client.requestData<void>(
      '${_path(message.conversationId)}/messages/${Uri.encodeComponent(message.id)}/moderation-feedback',
      method: 'PUT',
      data: {'rating': rating.name},
      cancelToken: cancel,
      decode: (raw) {
        final receipt = toMap(raw);
        if (receipt['message_id'] != message.id ||
            receipt['rating'] != rating.name) {
          throw const FormatException('Invalid moderation feedback receipt');
        }
      },
    );
    // 写后回读单条记录（`after: sequence - 1, limit: 1`），验证持久化后的最新状态。
    final rows = await _readPage(
      message.conversationId,
      target,
      cancel,
      after: message.sequence - 1,
      limit: 1,
    );
    final confirmed = rows.firstOrNull?.message;
    return confirmed != null &&
            confirmed.id == message.id &&
            confirmed.sequence == message.sequence &&
            confirmed.advice != null &&
            confirmed.rating == rating
        ? confirmed
        : null;
  }

  /// 为指定审核目标创建新的审核建议会话，并校验返回会话的用途、无群组绑定及标题一致。
  Future<String> create(ModerationAdviceTarget target, CancelToken cancel) {
    final title = _title(target);
    return _client.requestData(
      ApiPaths.aiConversations,
      method: 'POST',
      data: {'purpose': 'moderation', 'title': title},
      cancelToken: cancel,
      decode: (raw) {
        final row = toMap(raw);
        final id = _uuid(row['conversation_id']);
        if (id == null ||
            row['purpose'] != 'moderation' ||
            row['group_id'] != null ||
            row['title'] != title) {
          throw const FormatException('Invalid moderation conversation');
        }
        return id;
      },
    );
  }

  /// 触发针对目标实体的 AI 审核建议生成，支持显式选择 `moderation-advice` 技能与 SSE 流式回调。
  ///
  /// 证据不足返回 `false`；生成成功且校验新消息序号为 `sequence + 1` 后返回 `true`。
  Future<bool> generate(
    String id,
    ModerationAdviceTarget target,
    String locale,
    int sequence,
    CancelToken cancel, {
    bool selectSkill = false,
    void Function(String)? onDelta,
  }) => generateAiData<bool>(
    _client,
    '${_path(id)}/moderation-generate',
    method: 'POST',
    data: {
      'target_type': target.kind,
      'target_id': target.id,
      'locale': locale,
      'expected_sequence': sequence,
      if (selectSkill) 'skill_id': 'moderation-advice',
    },
    cancelToken: cancel,
    onDelta: onDelta,
    decode: (raw) {
      final data = toMap(raw);
      if (data['status'] == 'insufficient_evidence' &&
          data['message'] == null) {
        return false;
      }
      final receipt = toMap(data['message']);
      if (data['status'] == 'generated' &&
          _uuid(receipt['message_id']) != null &&
          receipt['conversation_id'] == id &&
          receipt['sequence_no'] == sequence + 1 &&
          receipt['role'] == 'assistant') {
        return true;
      }
      throw const FormatException('Invalid moderation generation receipt');
    },
  );
}
