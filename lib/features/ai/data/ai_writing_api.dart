// AI 写作助手、知识库问答（公开/个人/群组）及全局 AI 可用性检查的数据模型与 API 客户端。
// 向上游提供功能可用性与技能元数据探测、会话与消息分页 CRUD 以及流式生成调用；
// 内部对知识库作用域约束、引用凭证格式、技能列表一致性与助手消息序号回执执行严格校验。

import 'ai_stream.dart';

import 'package:dio/dio.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/utils/json_utils.dart';
import 'ai_model_version.dart';

/// 单个 AI 业务技能（Skill）的可用性元数据，用于 UI 展示与显式选择开关控制。
class AiSkillAvailability {
  const AiSkillAvailability({
    required this.id,
    required this.purpose,
    required this.version,
    required this.enabled,
    this.explicitSelection = false,
  });

  final String id;
  final String purpose;
  final int version;
  final bool enabled;
  final bool explicitSelection;
}

/// 全局 AI 各业务域的开关与模型推理就绪状态快照。
class AiAvailability {
  const AiAvailability({
    required this.knowledge,
    required this.writing,
    this.inference,
    this.group,
    this.moderation,
    this.groupInference,
    this.moderationInference,
    this.skills = const {},
    this.modelConfigRevision,
  });

  final bool knowledge;
  final bool writing;
  final ({bool knowledge, bool writing})? inference;
  final bool? group, moderation, groupInference, moderationInference;
  final Map<String, AiSkillAvailability> skills;
  final int? modelConfigRevision;

  // 后端协议固定的 4 个业务域与对应 `skill_id` 映射表。
  static const _skillIds = {
    'knowledge': 'knowledge-answer',
    'writing': 'writing-draft',
    'group': 'group-brief',
    'moderation': 'moderation-advice',
  };

  /// 计算群组草稿或审核建议工作流的综合展示状态：`disabled`、`unconfigured` 或 `enabled`。
  ///
  /// 优先检查功能总开关（关闭即 `disabled`），其次检查推理通道是否已配置（未配置即 `unconfigured`）。
  String workflowStatus({required bool forModeration}) {
    if ((forModeration ? moderation : group) == false) return 'disabled';
    if ((forModeration ? moderationInference : groupInference) == false) {
      return 'unconfigured';
    }
    return 'enabled';
  }

  // 解析可选的布尔功能标志；字段不存在返回 `null`，存在但非布尔类型则判定协议异常。
  static bool? _workflowFlag(Map data, String name) {
    if (!data.containsKey(name)) return null;
    final value = data[name];
    if (value is! bool) throw const FormatException('Invalid AI availability');
    return value;
  }

  // 解码并校验技能清单：要求覆盖全部 4 个固定用途、无重复、版本号为正安全整数，
  // 且每项技能的 `enabled` 状态必须与顶层对应业务域开关保持一致。
  static Map<String, AiSkillAvailability> _decodeSkills(
    Object? raw,
    Map<String, bool?> availability,
  ) {
    const invalid = FormatException('Invalid AI skill availability');
    if (raw is! List || raw.length != _skillIds.length) throw invalid;
    final skills = <String, AiSkillAvailability>{};
    for (final item in raw) {
      if (item is! Map<String, dynamic>) throw invalid;
      final purpose = item['purpose'];
      final id = item['id'];
      final version = item['version'];
      final enabled = item['enabled'];
      final explicitSelection = item['explicit_selection'];
      if (purpose is! String ||
          id is! String ||
          _skillIds[purpose] != id ||
          skills.containsKey(purpose) ||
          version is! num ||
          !version.isFinite ||
          version < 1 ||
          version > 9007199254740991 ||
          version != version.truncateToDouble() ||
          enabled is! bool ||
          (item.containsKey('explicit_selection') &&
              explicitSelection is! bool) ||
          availability[purpose] != enabled) {
        throw invalid;
      }
      skills[purpose] = AiSkillAvailability(
        id: id,
        purpose: purpose,
        version: version.toInt(),
        enabled: enabled,
        explicitSelection: explicitSelection == true,
      );
    }
    return Map.unmodifiable(skills);
  }

  /// 从 `/ai/availability` 响应解析可用性快照，兼容不含 `inference` 字段的旧版服务端。
  factory AiAvailability.fromJson(Map<String, dynamic> data) {
    final knowledge = data['knowledge'], writing = data['writing'];
    if (knowledge is! bool || writing is! bool) {
      throw const FormatException('Invalid AI availability');
    }
    final group = _workflowFlag(data, 'group');
    final moderation = _workflowFlag(data, 'moderation');
    final revision = data['model_config_revision'];
    if (revision != null &&
        (revision is! num ||
            !revision.isFinite ||
            revision < 1 ||
            revision > 999999999999999 ||
            revision != revision.truncateToDouble())) {
      throw const FormatException(
        'Invalid AI availability model configuration revision',
      );
    }
    final modelConfigRevision = (revision as num?)?.toInt();
    final skills = data.containsKey('skills')
        ? _decodeSkills(data['skills'], {
            'knowledge': knowledge,
            'writing': writing,
            'group': group,
            'moderation': moderation,
          })
        : const <String, AiSkillAvailability>{};
    // 兼容未下发 `inference` 细分字段的服务端版本。
    if (!data.containsKey('inference')) {
      return AiAvailability(
        knowledge: knowledge,
        writing: writing,
        group: group,
        moderation: moderation,
        skills: skills,
        modelConfigRevision: modelConfigRevision,
      );
    }
    final flags = data['inference'];
    if (flags is Map) {
      final modelKnowledge = flags['knowledge'],
          modelWriting = flags['writing'];
      if (modelKnowledge is bool && modelWriting is bool) {
        return AiAvailability(
          knowledge: knowledge,
          writing: writing,
          inference: (knowledge: modelKnowledge, writing: modelWriting),
          group: group,
          moderation: moderation,
          groupInference: _workflowFlag(flags, 'group'),
          moderationInference: _workflowFlag(flags, 'moderation'),
          skills: skills,
          modelConfigRevision: modelConfigRevision,
        );
      }
    }
    throw const FormatException('Invalid AI availability');
  }
}

/// 知识库问答的检索上下文范围：全站公开、个人内容或特定群组。
enum AiKnowledgeScope { public, personal, group }

/// 写作或知识库 AI 会话记录。
class AiConversation {
  const AiConversation({
    required this.id,
    required this.purpose,
    required this.title,
    required this.updatedAt,
    this.knowledgeScope = AiKnowledgeScope.public,
    this.groupId,
  });
  final String id;
  final String purpose;
  final String? title;
  final String updatedAt;
  final AiKnowledgeScope knowledgeScope;
  final int? groupId;

  /// 解析并校验单条会话数据；对知识库会话强制校验 `group` 作用域与 `groupId` 的充要绑定关系。
  factory AiConversation.fromJson(Map<String, dynamic> data) {
    final id = data['conversation_id'],
        purpose = data['purpose'],
        title = data['title'],
        updated = data['updated_at'],
        scope = data['knowledge_scope'],
        groupId = data['group_id'];
    final knowledgeScope = switch (scope) {
      null || 'public' => AiKnowledgeScope.public,
      'personal' => AiKnowledgeScope.personal,
      'group' => AiKnowledgeScope.group,
      _ => throw const FormatException('Invalid knowledge scope'),
    };
    // 校验 `groupId` 为合法安全正整数，且知识库会话为 `group` 作用域时必须且仅此时携带 `groupId`。
    if (id is! String ||
        id.isEmpty ||
        purpose is! String ||
        (title != null && title is! String) ||
        updated is! String ||
        (groupId != null &&
            (groupId is! int || groupId < 1 || groupId > 9007199254740991)) ||
        (purpose == 'knowledge' &&
            ((knowledgeScope == AiKnowledgeScope.group) !=
                (groupId != null)))) {
      throw const FormatException('Invalid AI conversation');
    }
    return AiConversation(
      id: id,
      purpose: purpose,
      title: title as String?,
      updatedAt: updated,
      knowledgeScope: knowledgeScope,
      groupId: groupId as int?,
    );
  }
}

/// AI 会话列表分页响应容器。
class AiConversationPage {
  const AiConversationPage({required this.items, required this.nextCursor});
  final List<AiConversation> items;
  final String? nextCursor;
}

/// 知识库问答助手回复中附带的可溯源引用条目（帖子、评论、群组内容或公开服务条款）。
class AiKnowledgeCitation {
  const AiKnowledgeCitation({
    required this.kind,
    required this.id,
    this.postId,
    this.groupId,
    this.version,
  });
  final String kind;
  final int id;
  final int? postId;
  final int? groupId;
  final String? version;

  /// 解析并校验引用条目：验证来源类别、64 位版本哈希、群组字段互斥性及条款编号范围（1..8）。
  factory AiKnowledgeCitation.fromJson(Map<String, dynamic> data) {
    final kind = data['kind'],
        id = data['id'],
        version = data['version'],
        postId = data['post_id'],
        groupId = data['group_id'];
    final group = kind == 'group_post' || kind == 'group_comment';
    // 校验群组来源必须同时给出有效 `post_id` 与 `group_id`；非群组来源不得包含 `group_id`；
    // 公开条款 `terms` 编号限定 1..8 且不得附带 `post_id`。
    if ((!group && kind != 'post' && kind != 'comment' && kind != 'terms') ||
        id is! int ||
        id < 1 ||
        id > 999999999999999 ||
        version is! String ||
        version.length != 64 ||
        !RegExp(r'^[0-9a-f]{64}$').hasMatch(version) ||
        (postId != null &&
            (postId is! int || postId < 1 || postId > 999999999999999)) ||
        (kind == 'post' && postId != null && postId != id) ||
        (group
            ? (postId == null ||
                  groupId is! int ||
                  groupId < 1 ||
                  groupId > 9007199254740991 ||
                  (kind == 'group_post' && postId != id))
            : data.containsKey('group_id')) ||
        (kind == 'terms' && (id > 8 || data.containsKey('post_id')))) {
      throw const FormatException('Invalid AI citation');
    }
    return AiKnowledgeCitation(
      kind: kind as String,
      id: id,
      postId: postId as int?,
      groupId: groupId as int?,
      version: version,
    );
  }
}

/// 写作或知识库会话中的单条对话消息。
class AiWritingMessage {
  const AiWritingMessage({
    required this.id,
    required this.sequence,
    required this.role,
    required this.content,
    this.modelVersion,
    this.configRevision,
    this.citations = const [],
  });

  final String id;
  final int sequence;
  final String role;
  final String content;
  final String? modelVersion;
  final int? configRevision;
  final List<AiKnowledgeCitation> citations;

  /// 解析并校验单条对话消息，仅接受 `user` / `assistant` 角色并过滤助手侧模型元数据。
  factory AiWritingMessage.fromJson(Map<String, dynamic> json) {
    final id = json['message_id'];
    final sequence = json['sequence_no'];
    final role = json['role'];
    final content = json['content'];
    if (id is! String ||
        id.isEmpty ||
        sequence is! int ||
        sequence < 1 ||
        sequence > 9999999999 ||
        (role != 'user' && role != 'assistant') ||
        content is! String) {
      throw const FormatException('Invalid AI message');
    }
    final citations = json['citations'];
    if (citations != null && citations is! List) {
      throw const FormatException('Invalid AI citations');
    }
    return AiWritingMessage(
      id: id,
      sequence: sequence,
      role: role as String,
      content: content,
      modelVersion: aiModelVersion(role, json['model_version']),
      configRevision: aiReplyConfigRevision(role, json['config_revision']),
      citations:
          (citations as List?)
              ?.map((item) => AiKnowledgeCitation.fromJson(toMap(item)))
              .toList() ??
          const [],
    );
  }
}

/// AI 写作、知识库问答与可用性探测的 API 客户端。
class AiWritingApi {
  AiWritingApi(this._client);
  final ApiClient _client;

  /// 获取当前全局 AI 功能可用性与技能配置状态。
  Future<AiAvailability> availability() => availabilityWithCancel(null);

  /// 获取全局 AI 可用性快照，支持通过 `CancelToken` 在弹窗关闭或会话切换时中止请求。
  Future<AiAvailability> availabilityWithCancel(CancelToken? token) =>
      _client.requestData<AiAvailability>(
        ApiPaths.aiAvailability,
        cancelToken: token,
        decode: (raw) => AiAvailability.fromJson(toMap(raw)),
      );

  /// 读取单条 AI 会话的详情元数据。
  Future<AiConversation> readConversation(String id) =>
      _client.requestData<AiConversation>(
        '${ApiPaths.aiConversations}/${Uri.encodeComponent(id)}',
        decode: (raw) => AiConversation.fromJson(toMap(raw)),
      );

  /// 按用途、知识库范围或群组 ID 过滤并分页查询历史会话列表（每页上限 50 条）。
  Future<AiConversationPage> listConversations({
    String? afterId,
    String? purpose,
    AiKnowledgeScope? knowledgeScope,
    int? groupId,
  }) => _client.requestData<AiConversationPage>(
    ApiPaths.aiConversations,
    query: {
      'limit': 50,
      if (afterId != null) 'after_id': afterId,
      if (purpose != null) 'purpose': purpose,
      if (knowledgeScope != null) 'knowledge_scope': knowledgeScope.name,
      if (groupId != null) 'group_id': groupId,
    },
    decode: (raw) {
      final data = toMap(raw),
          items = data['items'],
          next = data['next_cursor'];
      if (items is! List ||
          (next != null && (next is! String || next.isEmpty))) {
        throw const FormatException('Invalid AI conversation page');
      }
      return AiConversationPage(
        items: items
            .map((item) => AiConversation.fromJson(toMap(item)))
            .toList(),
        nextCursor: next as String?,
      );
    },
  );

  /// 创建新的写作辅助会话并返回会话 ID。
  Future<String> createConversation({String? title}) =>
      _client.requestData<String>(
        ApiPaths.aiConversations,
        method: 'POST',
        data: {'purpose': 'writing', if (title != null) 'title': title},
        decode: (data) {
          final id = toMap(data)['conversation_id'];
          if (id is! String || id.isEmpty) {
            throw const FormatException('Invalid AI conversation');
          }
          return id;
        },
      );

  /// 创建新的知识库问答会话（可指定检索作用域与所属群组）并返回会话 ID。
  Future<String> createKnowledgeConversation({
    String? title,
    AiKnowledgeScope? knowledgeScope,
    int? groupId,
  }) => _client.requestData<String>(
    ApiPaths.aiConversations,
    method: 'POST',
    data: {
      'purpose': 'knowledge',
      if (title != null) 'title': title,
      if (knowledgeScope != null) 'knowledge_scope': knowledgeScope.name,
      if (groupId != null) 'group_id': groupId,
    },
    decode: (data) {
      final id = toMap(data)['conversation_id'];
      if (id is! String || id.isEmpty) {
        throw const FormatException('Invalid AI conversation');
      }
      return id;
    },
  );

  /// 触发知识库问答生成；支持自定义检索词、显式选择 `knowledge-answer` 技能与 SSE 流式增量回调。
  ///
  /// 若检索证据不足返回 `false`；生成成功并校验助手消息回执后返回 `true`。
  Future<bool> generateKnowledge(
    String id, {
    String? searchPhrase,
    CancelToken? cancelToken,
    bool selectSkill = false,
    int? expectedSequence,
    void Function(String)? onDelta,
  }) => generateAiData<bool>(
    _client,
    '${ApiPaths.aiConversations}/${Uri.encodeComponent(id)}/knowledge-generate',
    method: 'POST',
    cancelToken: cancelToken,
    onDelta: onDelta,
    data: searchPhrase == null && !selectSkill && expectedSequence == null
        ? null
        : {
            if (searchPhrase != null) 'search_phrase': searchPhrase,
            if (selectSkill) 'skill_id': 'knowledge-answer',
            if (expectedSequence != null) 'expected_sequence': expectedSequence,
          },
    decode: (data) {
      final result = toMap(data);
      final status = result['status'];
      // 服务端无足够相关资料作答时返回 `insufficient_evidence` 且不产生助手消息。
      if (status == 'insufficient_evidence' && result['message'] == null) {
        return false;
      }
      if (status == 'generated') {
        _validateAssistantReceipt(result['message'], id, expectedSequence);
        return true;
      }
      throw const FormatException('Invalid knowledge generation result');
    },
  );

  /// 向指定会话追加一条用户消息，并校验回执后返回服务端分配的消息序号 `sequence_no`。
  Future<int> appendMessage(String id, String content) =>
      _client.requestData<int>(
        '${ApiPaths.aiConversations}/${Uri.encodeComponent(id)}/messages',
        method: 'POST',
        data: {'content': content},
        decode: (data) => _messageReceiptSequence(data, id, 'user'),
      );

  /// 触发写作助手回复生成；支持显式选择 `writing-draft` 技能、期望序号校验及 SSE 流式预览。
  Future<void> generate(
    String id, {
    CancelToken? cancelToken,
    bool selectSkill = false,
    int? expectedSequence,
    void Function(String)? onDelta,
  }) async {
    await generateAiData<void>(
      _client,
      '${ApiPaths.aiConversations}/${Uri.encodeComponent(id)}/generate',
      method: 'POST',
      data: selectSkill || expectedSequence != null
          ? {
              if (selectSkill) 'skill_id': 'writing-draft',
              if (expectedSequence != null)
                'expected_sequence': expectedSequence,
            }
          : null,
      cancelToken: cancelToken,
      onDelta: onDelta,
      decode: (data) => _validateAssistantReceipt(data, id, expectedSequence),
    );
  }

  // 校验助手生成回执合法，并在提供 `expectedSequence` 时要求新序号严格为 `expectedSequence + 1`。
  void _validateAssistantReceipt(
    Object? raw,
    String id,
    int? expectedSequence,
  ) {
    final sequence = _messageReceiptSequence(raw, id, 'assistant');
    if (expectedSequence != null && sequence != expectedSequence + 1) {
      throw const FormatException('Invalid AI assistant sequence');
    }
  }

  // 校验消息写入/生成回执的会话归属、角色与合法序号范围并返回 `sequence_no`。
  int _messageReceiptSequence(Object? raw, String id, String role) {
    final receipt = toMap(raw);
    final message = receipt['message_id'];
    final sequence = receipt['sequence_no'];
    if (receipt['conversation_id'] != id ||
        receipt['role'] != role ||
        message is! String ||
        message.isEmpty ||
        sequence is! int ||
        sequence < 1 ||
        sequence > 9999999999) {
      throw const FormatException('Invalid AI message receipt');
    }
    return sequence;
  }

  /// 删除指定的 AI 会话。
  Future<void> deleteConversation(String id) async {
    await _client.request<void>(
      '${ApiPaths.aiConversations}/${Uri.encodeComponent(id)}',
      method: 'DELETE',
      decode: (_) {},
    );
  }

  /// 分页拉取指定会话的消息列表（单页上限 50 条），同时验证消息会话归属一致性与 ID 去重。
  Future<List<AiWritingMessage>> listMessages(
    String id, {
    int afterSequence = 0,
    int? beforeSequence,
  }) => _client.requestData<List<AiWritingMessage>>(
    '${ApiPaths.aiConversations}/${Uri.encodeComponent(id)}/messages',
    query: {
      if (beforeSequence == null) 'after_sequence': afterSequence,
      if (beforeSequence != null) 'before_sequence': beforeSequence,
      'limit': 50,
    },
    decode: (value) {
      if (value is! List || value.length > 50) {
        throw const FormatException('Invalid AI message page');
      }
      final messageIds = <String>{};
      return value.map((item) {
        final row = toMap(item);
        if (row['conversation_id'] != id) {
          throw const FormatException(
            'AI message belongs to another conversation',
          );
        }
        final message = AiWritingMessage.fromJson(row);
        if (!messageIds.add(message.id)) {
          throw const FormatException('Duplicate AI history message');
        }
        return message;
      }).toList();
    },
  );
}
