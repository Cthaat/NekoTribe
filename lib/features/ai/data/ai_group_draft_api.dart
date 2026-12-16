// 群组 AI 草稿（周报、FAQ、公告、活动方案）会话与生成接口封装。
// 基于 `ApiClient` 与 SSE 工具 `generateAiData` 完成会话列表、创建、消息分页、删除与流式草稿生成，
// 并对会话归属、引用来源、工具白名单及消息序列号等后端协议不变量执行严格校验。

import 'ai_stream.dart';

import 'package:dio/dio.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/utils/json_utils.dart';
import 'ai_conversation_page.dart';
import 'ai_model_version.dart';

/// 群组 AI 草稿类型枚举，映射后端生成接口的 `kind` 参数值。
enum GroupDraftKind {
  weeklyReport('weekly_report'),
  faq('faq'),
  announcement('announcement'),
  activityPlan('activity_plan');

  const GroupDraftKind(this.key);

  /// 传输给后端的草稿类型标识。
  final String key;
}

/// 群组草稿引用的社区来源条目（帖子或评论及其所属 `postId`）。
typedef GroupDraftSource = ({String kind, int id, int postId});

/// 群组草稿会话中的单条消息记录，包含内容、助手模型元数据以及引用来源/调用工具清单。
typedef GroupDraftMessage = ({
  String id,
  int sequence,
  String role,
  String content,
  String? modelVersion,
  int? configRevision,
  List<GroupDraftSource> sources,
  List<String> tools,
});

/// 群组草稿会话概要信息。
typedef GroupDraftConversation = ({
  String id,
  String purpose,
  int? groupId,
  String? title,
  String updatedAt,
});

/// 群组草稿会话分页结果，包含当前页会话列表与下一页游标。
typedef GroupDraftHistory = ({
  List<GroupDraftConversation> items,
  String? next,
});

// 严格匹配 UUID v4 格式的会话 ID 正则。
final _conversationId = RegExp(
  r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
  caseSensitive: false,
);
// 服务端允许在群组草稿助手消息中声明的分析工具白名单。
const _groupToolNames = {
  'public_search',
  'public_statistics',
  'community_sentiment_summary',
};
// 校验正整数是否落在 IEEE 754 安全整数上限（2^53 - 1）以内。
bool _validNumber(Object? value) =>
    value is int && value > 0 && value <= 9007199254740991;
// 校验会话 ID 是否为标准 36 位 UUID v4 字符串。
bool _validConversation(Object? value) =>
    value is String && value.length == 36 && _conversationId.hasMatch(value);

/// 解析并校验单条群组草稿会话记录，字段类型或范围不合法时抛出 `FormatException`。
GroupDraftConversation _conversation(Object? raw) {
  final data = toMap(raw);
  final id = data['conversation_id'],
      purpose = data['purpose'],
      groupId = data['group_id'],
      title = data['title'],
      updatedAt = data['updated_at'];
  if (!_validConversation(id) ||
      purpose is! String ||
      (groupId != null && !_validNumber(groupId)) ||
      (title != null && title is! String) ||
      updatedAt is! String) {
    throw const FormatException('Invalid AI group conversation');
  }
  return (
    id: id as String,
    purpose: purpose,
    groupId: groupId as int?,
    title: title as String?,
    updatedAt: updatedAt,
  );
}

/// 解析并校验草稿引用来源；当来源类型为 `post` 时要求 `source_id` 与 `post_id` 一致。
GroupDraftSource _source(Object? raw) {
  final data = toMap(raw);
  final kind = data['kind'], id = data['source_id'], postId = data['post_id'];
  if ((kind != 'post' && kind != 'comment') ||
      !_validNumber(id) ||
      !_validNumber(postId) ||
      (kind == 'post' && id != postId)) {
    throw const FormatException('Invalid AI group source');
  }
  return (kind: kind as String, id: id as int, postId: postId as int);
}

/// 解析并校验群组草稿会话中的单条消息，确保消息归属、序号范围、来源数量及工具协议合法。
GroupDraftMessage _message(Object? raw, String conversationId) {
  final data = toMap(raw);
  final id = data['message_id'],
      sequence = data['sequence_no'],
      role = data['role'],
      content = data['content'],
      sources = data['group_sources'],
      tools = data['group_tools'];
  // 校验消息必须归属目标会话、序号合法且引用来源不超过 8 条。
  if (data['conversation_id'] != conversationId ||
      id is! String ||
      id.isEmpty ||
      sequence is! int ||
      sequence < 1 ||
      sequence > 9999999999 ||
      role is! String ||
      content is! String ||
      (sources != null && (sources is! List || sources.length > 8))) {
    throw const FormatException('Invalid AI group message');
  }
  // 若携带 `group_tools` 字段，仅允许出现在有来源支撑的助手消息中，
  // 且工具列表必须包含 `public_search`、无重复项并全部命中白名单。
  if (data.containsKey('group_tools') &&
      (role != 'assistant' ||
          sources is! List ||
          sources.isEmpty ||
          tools is! List ||
          tools.length > _groupToolNames.length ||
          !tools.contains('public_search') ||
          tools.toSet().length != tools.length ||
          !tools.every(_groupToolNames.contains))) {
    throw const FormatException('Invalid AI group tools');
  }
  return (
    id: id,
    sequence: sequence,
    role: role,
    content: content,
    modelVersion: aiModelVersion(role, data['model_version']),
    configRevision: aiReplyConfigRevision(role, data['config_revision']),
    sources: (sources as List<Object?>?)?.map(_source).toList() ?? const [],
    tools: (tools as List<Object?>?)?.cast<String>().toList() ?? const [],
  );
}

/// 群组 AI 草稿业务 API 客户端。
class AiGroupDraftApi {
  AiGroupDraftApi(this._client);
  final ApiClient _client;

  // 拼接单个 AI 会话的资源路径并对会话 ID 做 URL 编码。
  static String _path(String id) =>
      '${ApiPaths.aiConversations}/${Uri.encodeComponent(id)}';

  /// 分页查询指定群组下的 AI 草稿会话列表，并校验翻页游标单调性。
  Future<GroupDraftHistory> history(
    int groupId,
    String? after,
    CancelToken cancel,
  ) => _client.requestData<GroupDraftHistory>(
    ApiPaths.aiConversations,
    query: {
      'limit': 50,
      'purpose': 'group',
      'group_id': groupId,
      if (after != null) 'after_id': after,
    },
    cancelToken: cancel,
    decode: (raw) {
      final data = toMap(raw),
          items = data['items'],
          next = data['next_cursor'];
      if (items is! List || items.length > 50) {
        throw const FormatException('Invalid AI group history');
      }
      final entries = items.map(_conversation).toList();
      return (
        items: entries,
        next: validateAiConversationPage(
          entries.map((item) => item.id),
          after,
          next,
        ),
      );
    },
  );

  /// 为指定群组创建新的群组草稿会话，并校验返回会话的 `purpose` 与 `groupId` 作用域一致。
  Future<GroupDraftConversation> create(int groupId, CancelToken cancel) =>
      _client.requestData<GroupDraftConversation>(
        ApiPaths.aiConversations,
        method: 'POST',
        data: {'purpose': 'group', 'group_id': groupId},
        cancelToken: cancel,
        decode: (raw) {
          final entry = _conversation(raw);
          if (entry.purpose != 'group' || entry.groupId != groupId) {
            throw const FormatException('Invalid AI group scope');
          }
          return entry;
        },
      );

  /// 拉取指定会话的一页消息，支持基于 `after` 向后或基于 `before` 向前翻页。
  ///
  /// 校验消息条数上限、ID 唯一性以及序列号严格递增且不越过 `before` 上界。
  Future<List<GroupDraftMessage>> messages(
    String id,
    int after,
    int limit,
    CancelToken cancel, {
    int? before,
  }) => _client.requestData<List<GroupDraftMessage>>(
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
        throw const FormatException('Invalid AI group messages');
      }
      final entries = raw.map((row) => _message(row, id)).toList();
      // 逐条验证消息无重复且序列号严格递增、满足翻页边界约束。
      final ids = <String>{};
      var previous = after;
      for (final entry in entries) {
        if (!ids.add(entry.id) ||
            entry.sequence <= previous ||
            (before != null && entry.sequence >= before)) {
          throw const FormatException('Invalid AI history page');
        }
        previous = entry.sequence;
      }
      return entries;
    },
  );

  /// 删除指定的群组草稿会话，要求服务端返回空数据回执。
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

  /// 触发群组草稿生成；若提供 `onDelta` 则走 SSE 流式接收增量文本。
  ///
  /// 通过 `expected_sequence` 与服务端执行序号一致性校验：
  /// 证据不足返回 `false`；生成成功且新消息序号为 `sequence + 1` 时返回 `true`。
  Future<bool> generate(
    String id,
    GroupDraftKind kind,
    int sequence,
    CancelToken cancel, {
    bool explicitlySelectGroupBrief = false,
    String? searchTerm,
    void Function(String)? onDelta,
  }) => generateAiData<bool>(
    _client,
    '${_path(id)}/group-generate',
    method: 'POST',
    data: {
      'kind': kind.key,
      'expected_sequence': sequence,
      if (explicitlySelectGroupBrief) 'skill_id': 'group-brief',
      if (searchTerm != null) 'search_term': searchTerm,
    },
    cancelToken: cancel,
    onDelta: onDelta,
    decode: (raw) {
      final data = toMap(raw);
      // 服务端检索到的群组公开证据不足时，不落库助手消息并返回 `false`。
      if (data['status'] == 'insufficient_evidence' &&
          data['message'] == null) {
        return false;
      }
      // 成功生成时需核对助手消息回执归属与序号递增（`sequence + 1`）。
      final receipt = toMap(data['message']);
      final messageId = receipt['message_id'];
      if (data['status'] == 'generated' &&
          messageId is String &&
          messageId.isNotEmpty &&
          receipt['conversation_id'] == id &&
          receipt['sequence_no'] == sequence + 1 &&
          receipt['role'] == 'assistant') {
        return true;
      }
      throw const FormatException('Invalid AI group generation receipt');
    },
  );
}
