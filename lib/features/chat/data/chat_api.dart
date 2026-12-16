// 聊天模块核心 v2 REST API 客户端封装。
// 负责群组与频道管理、频道消息收发/编辑/删除/反应/置顶/已读与静音，以及私信会话、消息与已读回执接口。
// 在请求前后对 ID 范围、分页信封、回执一致性与主键去重执行严格断言，防止脏响应污染页面状态。

import 'package:dio/dio.dart';

import '../../../core/constants/api_paths.dart';
import '../../../core/network/api_client.dart';
import '../../../core/network/api_response.dart';
import '../../../core/utils/json_utils.dart';
import '../domain/chat_models.dart';

/// 聊天业务 REST API 门面，基于 `ApiClient` 提供群频道与私信读写能力。
class ChatApi {
  ChatApi(this._client);

  final ApiClient _client;

  /// 分页获取当前用户可见的聊天群组列表（每页固定 20 条）。
  Future<PagedResult<V2ChatGroup>> listChatGroups({int page = 1}) {
    return _client.requestPaged<V2ChatGroup>(
      ApiPaths.chatGroups,
      query: {'page': page, 'page_size': 20},
      decodeItem: (item) => V2ChatGroup.fromJson(toMap(item)),
    );
  }

  /// 获取指定群组下的频道列表，校验每个频道归属 `groupId` 且 `channel_id` 无重复。
  Future<List<V2ChatChannel>> listChannels(int groupId) {
    return _client.requestData<List<V2ChatChannel>>(
      '${ApiPaths.chatGroups}/$groupId/channels',
      decode: (data) {
        if (data is! List<Object?>) {
          throw const FormatException('Invalid chat channel list');
        }
        // 使用集合去重，防止服务端返回重复 channel_id 导致列表键冲突。
        final ids = <int>{};
        return data.map((item) {
          final channel = _confirmChannel(item, groupId: groupId);
          if (!ids.add(channel.channelId)) {
            throw const FormatException('Invalid chat channel list');
          }
          return channel;
        }).toList();
      },
    );
  }

  /// 获取指定群组的成员列表（含角色与在线状态）。
  Future<List<V2ChatMember>> listMembers(int groupId) {
    return _client.requestList<V2ChatMember>(
      '${ApiPaths.chatGroups}/$groupId/members',
      decodeItem: (item) => V2ChatMember.fromJson(toMap(item)),
    );
  }

  /// 在指定群组内新建频道，并校验返回的频道实体归属该群组。
  Future<V2ChatChannel> createChannel({
    required int groupId,
    required String name,
    String type = 'text',
    String? category,
    bool isPrivate = false,
  }) {
    return _client.requestData<V2ChatChannel>(
      '${ApiPaths.chatGroups}/$groupId/channels',
      method: 'POST',
      data: {
        'name': name,
        'type': type,
        if (category != null) 'category': category,
        'is_private': isPrivate,
      },
      decode: (data) => _confirmChannel(data, groupId: groupId),
    );
  }

  /// 更新频道名称、分组或私密属性，并校验回执中的 `channel_id` 与目标一致。
  Future<V2ChatChannel> updateChannel({
    required int channelId,
    String? name,
    String? category,
    bool? isPrivate,
  }) {
    return _client.requestData<V2ChatChannel>(
      '${ApiPaths.chatChannels}/$channelId',
      method: 'PATCH',
      data: {
        if (name != null) 'name': name,
        if (category != null) 'category': category,
        if (isPrivate != null) 'is_private': isPrivate,
      },
      decode: (data) => _confirmChannel(data, channelId: channelId),
    );
  }

  /// 删除指定频道，并对服务端成功信封的 `code`/`message`/`data`/`meta` 做精确契约验证。
  Future<void> deleteChannel(int channelId) async {
    await _client.request<void>(
      '${ApiPaths.chatChannels}/$channelId',
      method: 'DELETE',
      decode: (_) {},
      validateSuccessEnvelope: (value) {
        if (value is! Map<String, Object?> ||
            value['code'] != 200 ||
            value['message'] != 'chat channel deleted' ||
            !value.containsKey('data') ||
            value['data'] != null ||
            !value.containsKey('meta') ||
            value['meta'] != null) {
          throw const FormatException('Invalid chat channel delete response');
        }
      },
    );
  }

  /// 校验频道写入或列表响应的主键范围及可选的 `groupId`/`channelId` 上下文一致性。
  V2ChatChannel _confirmChannel(Object? data, {int? groupId, int? channelId}) {
    final channel = toMap(data);
    final id = channel['channel_id'];
    final group = channel['group_id'];
    if (id is! int ||
        id <= 0 ||
        id > 9007199254740991 ||
        group is! int ||
        group <= 0 ||
        group > 9007199254740991 ||
        (groupId != null && group != groupId) ||
        (channelId != null && id != channelId)) {
      throw const FormatException('Invalid chat channel write response');
    }
    return V2ChatChannel.fromJson(channel);
  }

  /// 分页查询频道消息历史，支持关键词、发送者与时间范围筛选。
  Future<PagedResult<V2ChatMessage>> listMessages({
    required int channelId,
    int page = 1,
    int size = 30,
    String? search,
    int? senderId,
    DateTime? startAt,
    DateTime? endAt,
    // Kept for API compatibility; server pagination is page/page_size only
    // and ignores `before`. Prefer page-based history loading in screens.
    int? beforeMessageId,
  }) {
    const invalid = FormatException('Invalid channel message history response');
    return _readChatPage<V2ChatMessage>(
      '${ApiPaths.chatChannels}/$channelId/messages',
      page: page,
      size: size,
      filters: {
        if (beforeMessageId != null) 'before': beforeMessageId,
        ..._messageFilters(search, senderId, startAt, endAt),
      },
      invalid: invalid,
      idOf: (message) => message.messageId,
      decodeItem: (item) {
        final message = toMap(item);
        // 历史列表中仅接受属于当前频道且未软删除的有效消息。
        if (message['channel_id'] is! int ||
            message['channel_id'] != channelId ||
            !_safeId(message['message_id']) ||
            !_safeId(message['group_id']) ||
            message['is_deleted'] != false) {
          throw invalid;
        }
        return V2ChatMessage.fromJson(message);
      },
    );
  }

  /// 向指定频道发送消息，支持引用回复、媒体附件与消息类型指定。
  Future<V2ChatMessage> sendChannelMessage({
    required int channelId,
    required String content,
    int? replyToMessageId,
    List<int> mediaIds = const [],
    String messageType = 'text',
  }) {
    return _client.requestData<V2ChatMessage>(
      '${ApiPaths.chatChannels}/$channelId/messages',
      method: 'POST',
      data: {
        'content': content,
        'message_type': messageType,
        if (replyToMessageId != null) 'reply_to_message_id': replyToMessageId,
        if (mediaIds.isNotEmpty) 'media_ids': mediaIds,
      },
      decode: (data) => V2ChatMessage.fromJson(toMap(data)),
    );
  }

  /// 编辑指定频道消息正文，并校验回执内容与裁剪后的新文本一致。
  Future<V2ChatMessage> editMessage({
    required int messageId,
    required String content,
  }) {
    return _client.requestData<V2ChatMessage>(
      '${ApiPaths.chatMessages}/$messageId',
      method: 'PATCH',
      data: {'content': content},
      decode: (data) {
        final receipt = toMap(data);
        if (receipt['content'] != content.trim()) {
          throw const FormatException('Invalid chat message edit response');
        }
        return _confirmMessageMutation(messageId, receipt);
      },
    );
  }

  /// 删除指定频道消息，严格验证服务端返回的删除确认信封。
  Future<void> deleteMessage(int messageId) async {
    await _client.request<void>(
      '${ApiPaths.chatMessages}/$messageId',
      method: 'DELETE',
      decode: (_) {},
      validateSuccessEnvelope: (value) {
        if (value is! Map<String, Object?> ||
            value['code'] != 200 ||
            value['message'] != 'chat message deleted' ||
            !value.containsKey('data') ||
            value['data'] != null ||
            !value.containsKey('meta') ||
            value['meta'] != null) {
          throw const FormatException('Invalid chat message delete response');
        }
      },
    );
  }

  /// 为频道消息添加表情反应。
  Future<V2ChatMessage> reactMessage({
    required int messageId,
    required String emoji,
  }) => _setMessageReaction(messageId, emoji, true);

  /// 取消当前用户对频道消息的指定表情反应。
  Future<V2ChatMessage> unreactMessage({
    required int messageId,
    required String emoji,
  }) => _setMessageReaction(messageId, emoji, false);

  /// 执行频道消息表情反应变更（`POST` 添加 / `DELETE` 取消），并验证回执中目标表情状态匹配操作意图。
  Future<V2ChatMessage> _setMessageReaction(
    int messageId,
    String emoji,
    bool reacted,
  ) {
    return _client.requestData<V2ChatMessage>(
      '${ApiPaths.chatMessages}/$messageId/reactions',
      method: reacted ? 'POST' : 'DELETE',
      data: {'emoji': emoji},
      decode: (data) {
        final receipt = toMap(data);
        final reactions = receipt['reactions'];
        if (reactions is! List<Object?>) {
          throw const FormatException('Invalid chat reaction response');
        }
        // 遍历校验反应列表无重复 emoji、计数合法，并提取目标 emoji 的最终本人态。
        final emojis = <String>{};
        var targetReacted = false;
        for (final entry in reactions) {
          final reaction = toMap(entry);
          final symbol = reaction['emoji'];
          final selected = reaction['reacted_by_me'];
          if (symbol is! String ||
              symbol.isEmpty ||
              !emojis.add(symbol) ||
              !_safeId(reaction['count']) ||
              selected is! bool) {
            throw const FormatException('Invalid chat reaction response');
          }
          if (symbol == emoji.trim()) targetReacted = selected;
        }
        if (targetReacted != reacted) {
          throw const FormatException('Invalid chat reaction response');
        }
        return _confirmMessageMutation(messageId, receipt);
      },
    );
  }

  /// 将频道消息置顶。
  Future<V2ChatMessage> pinMessage(int messageId) =>
      _setMessagePinStatus(messageId, true);

  /// 取消频道消息置顶。
  Future<V2ChatMessage> unpinMessage(int messageId) =>
      _setMessagePinStatus(messageId, false);

  /// 设置频道消息置顶状态，并断言回执中的 `is_pinned` 与请求值一致。
  Future<V2ChatMessage> _setMessagePinStatus(int messageId, bool isPinned) {
    return _client.requestData<V2ChatMessage>(
      '${ApiPaths.chatMessages}/$messageId/pin-status',
      method: 'PUT',
      data: {'is_pinned': isPinned},
      decode: (data) {
        final receipt = toMap(data);
        if (receipt['is_pinned'] != isPinned) {
          throw const FormatException('Invalid chat message pin response');
        }
        return _confirmMessageMutation(messageId, receipt);
      },
    );
  }

  /// 校验频道消息变更接口（编辑/反应/置顶）回执的主键归属与未删除状态。
  V2ChatMessage _confirmMessageMutation(
    int messageId,
    Map<String, Object?> receipt,
  ) {
    if (!_safeId(receipt['message_id']) ||
        receipt['message_id'] != messageId ||
        !_safeId(receipt['channel_id']) ||
        !_safeId(receipt['group_id']) ||
        receipt['is_deleted'] != false) {
      throw const FormatException('Invalid chat message response');
    }
    return V2ChatMessage.fromJson(receipt);
  }

  /// 上报频道已读游标（允许 `lastReadMessageId` 为空以标记当前位置已读）。
  Future<void> setChannelReadStatus({
    required int channelId,
    int? lastReadMessageId,
  }) async {
    await _client.request<void>(
      '${ApiPaths.chatChannels}/$channelId/read-status',
      method: 'PUT',
      data: {'last_read_message_id': lastReadMessageId},
      decode: (_) {},
    );
  }

  /// 切换指定频道的个人静音状态，返回经服务端确认后的最新静音布尔值。
  Future<bool> setChannelMuteStatus({
    required int channelId,
    required bool isMuted,
  }) {
    return _client.requestData<bool>(
      '${ApiPaths.chatChannels}/$channelId/mute-status',
      method: 'PUT',
      data: {'is_muted': isMuted},
      decode: (data) {
        final receipt = toMap(data);
        final confirmed = receipt['is_muted'];
        if (receipt['channel_id'] is! int ||
            receipt['channel_id'] != channelId ||
            confirmed is! bool) {
          throw const FormatException('Invalid channel mute acknowledgement');
        }
        return confirmed;
      },
    );
  }

  /// 分页获取当前用户的私信会话列表（每页固定 20 条）。
  Future<PagedResult<V2DirectConversation>> listConversations({int page = 1}) =>
      _readDirectConversations(page: page, size: 20);

  /// 按 `conversationId` 精确查询单条私信会话；不存在时返回 `null`。
  Future<V2DirectConversation?> getDirectConversation(
    int conversationId,
  ) async {
    if (!_safeId(conversationId)) {
      throw const FormatException('Invalid direct conversation ID');
    }
    final result = await _readDirectConversations(
      page: 1,
      size: 1,
      conversationId: conversationId,
    );
    return result.items.isEmpty ? null : result.items.single;
  }

  /// 私信会话列表与单条查询的底层实现，严格校验会话 ID、对端用户 ID 与未读数范围。
  Future<PagedResult<V2DirectConversation>> _readDirectConversations({
    required int page,
    required int size,
    int? conversationId,
  }) {
    const invalid = FormatException(
      'Invalid direct conversation list response',
    );
    return _readChatPage<V2DirectConversation>(
      ApiPaths.chatDirectConversations,
      page: page,
      size: size,
      filters: {if (conversationId != null) 'conversation_id': conversationId},
      invalid: invalid,
      idOf: (conversation) => conversation.conversationId,
      decodeItem: (item) {
        final conversation = toMap(item);
        final participant = toMap(conversation['participant']);
        final unread = conversation['unread_count'];
        if (!_safeId(conversation['conversation_id']) ||
            (conversationId != null &&
                conversation['conversation_id'] != conversationId) ||
            !_safeId(participant['user_id']) ||
            unread is! int ||
            unread < 0 ||
            unread > 9007199254740991) {
          throw invalid;
        }
        return V2DirectConversation.fromJson(conversation);
      },
    );
  }

  /// 与目标用户打开或复用私信会话，并校验返回的对端用户与 `userId` 一致。
  Future<V2DirectConversation> openConversation({required int userId}) {
    return _client.requestData<V2DirectConversation>(
      ApiPaths.chatDirectConversations,
      method: 'POST',
      data: {'target_user_id': userId},
      decode: (data) {
        final receipt = toMap(data);
        final participant = toMap(receipt['participant']);
        final id = receipt['conversation_id'];
        if (!_safeId(id) ||
            participant['user_id'] is! int ||
            participant['user_id'] != userId) {
          throw const FormatException('Invalid direct conversation response');
        }
        return V2DirectConversation.fromJson(receipt);
      },
    );
  }

  /// 分页查询私信消息历史，支持是否自动标记已读（`markRead`）及搜索/发送者/时间范围筛选。
  Future<PagedResult<V2DirectMessage>> listDirectMessages({
    required int conversationId,
    int page = 1,
    int size = 30,
    bool markRead = true,
    String? search,
    int? senderId,
    DateTime? startAt,
    DateTime? endAt,
    // Kept for API compatibility; server pagination is page/page_size only
    // and ignores `before`. Prefer page-based history loading in screens.
    int? beforeMessageId,
  }) {
    const invalid = FormatException('Invalid direct message history response');
    return _readChatPage<V2DirectMessage>(
      _directMessagesPath(conversationId),
      page: page,
      size: size,
      filters: {
        if (beforeMessageId != null) 'before': beforeMessageId,
        if (!markRead) 'mark_read': false,
        ..._messageFilters(search, senderId, startAt, endAt),
      },
      invalid: invalid,
      idOf: (message) => message.messageId,
      decodeItem: (item) => _decodeDirectMessage(item, conversationId),
    );
  }

  /// 组装频道/私信通用的消息筛选参数，时间边界统一截断至 UTC 毫秒级 ISO 字符串。
  Map<String, Object> _messageFilters(
    String? search,
    int? senderId,
    DateTime? startAt,
    DateTime? endAt,
  ) {
    // 通过 millisecondsSinceEpoch 归一为毫秒精度，避免跨平台出现微秒格式差异。
    String utcMilliseconds(DateTime date) =>
        DateTime.fromMillisecondsSinceEpoch(
          date.millisecondsSinceEpoch,
          isUtc: true,
        ).toIso8601String();
    final query = search?.trim() ?? '';
    return {
      if (query.isNotEmpty) 'q': query,
      if (senderId != null) 'sender_id': senderId,
      if (startAt != null) 'start_at': utcMilliseconds(startAt),
      if (endAt != null) 'end_at': utcMilliseconds(endAt),
    };
  }

  /// 读取私信会话双方的已读游标与当前未读计数。
  Future<V2DirectReadStatus> getDirectReadStatus({
    required int conversationId,
    CancelToken? cancelToken,
  }) => _readDirectStatus(
    conversationId: conversationId,
    cancelToken: cancelToken,
  );

  /// 推进当前用户在指定私信会话的已读游标，要求 `lastReadMessageId` 为安全正整数。
  Future<V2DirectReadStatus> setDirectReadStatus({
    required int conversationId,
    required int lastReadMessageId,
    CancelToken? cancelToken,
  }) {
    if (!_safeId(lastReadMessageId)) {
      throw const FormatException('Invalid direct read cursor');
    }
    return _readDirectStatus(
      conversationId: conversationId,
      lastReadMessageId: lastReadMessageId,
      cancelToken: cancelToken,
    );
  }

  /// 统一的私信已读状态读写方法：`lastReadMessageId` 为空时走 `GET`，否则走 `PUT`。
  /// 响应强校验固定 4 字段结构，并保证写入后的自身已读游标不小于请求游标（单调不回退）。
  Future<V2DirectReadStatus> _readDirectStatus({
    required int conversationId,
    int? lastReadMessageId,
    CancelToken? cancelToken,
  }) {
    if (!_safeId(conversationId)) {
      throw const FormatException('Invalid direct conversation ID');
    }
    return _client.requestData(
      '${ApiPaths.chatDirectConversations}/$conversationId/read-status',
      method: lastReadMessageId == null ? 'GET' : 'PUT',
      data: lastReadMessageId == null
          ? null
          : {'last_read_message_id': lastReadMessageId},
      cancelToken: cancelToken,
      decode: (raw) {
        final data = toMap(raw);
        final own = data['last_read_message_id'],
            peer = data['participant_last_read_message_id'];
        final unread = data['unread_count'];
        // 严格校验响应仅包含契约定义的 4 个键，并确认推进后的 own 游标未回退。
        if (data.length != 4 ||
            !_safeId(data['conversation_id']) ||
            data['conversation_id'] != conversationId ||
            !data.containsKey('last_read_message_id') ||
            (own != null && !_safeId(own)) ||
            !data.containsKey('participant_last_read_message_id') ||
            (peer != null && !_safeId(peer)) ||
            unread is! int ||
            unread < 0 ||
            unread > 9007199254740991 ||
            (lastReadMessageId != null &&
                (own is! int || own < lastReadMessageId))) {
          throw const FormatException('Invalid direct read status');
        }
        return (
          conversationId: conversationId,
          lastReadMessageId: own as int?,
          participantLastReadMessageId: peer as int?,
          unreadCount: unread,
        );
      },
    );
  }

  /// 通用聊天分页请求封装，校验分页元数据与请求参数一致、单页长度不越界且主键无重复。
  Future<PagedResult<T>> _readChatPage<T>(
    String path, {
    required int page,
    required int size,
    required FormatException invalid,
    required T Function(Object?) decodeItem,
    required int Function(T) idOf,
    Map<String, Object> filters = const {},
  }) async {
    final query = <String, dynamic>{
      'page': page,
      'page_size': size,
      ...filters,
    };
    final result = await _client.request<List<T>>(
      path,
      query: query,
      validateSuccessEnvelope: (value) {
        if (value is! Map<String, Object?> || value['code'] != 200) {
          throw invalid;
        }
        final meta = value['meta'];
        // 核对回包页码与每页条数与本次请求完全匹配，防止缓存错页或协议异常。
        if (meta is! Map ||
            meta['page'] is! int ||
            meta['page'] != page ||
            meta['page_size'] is! int ||
            meta['page_size'] != size ||
            meta['has_next'] is! bool) {
          throw invalid;
        }
        final total = meta['total'];
        if (total is! int || total < 0 || total > 9007199254740991) {
          throw invalid;
        }
      },
      decode: (data) {
        if (data is! List<Object?> || data.length > size) throw invalid;
        // 通过主键去重，避免同页内出现重复记录导致 UI 渲染异常。
        final ids = <int>{};
        return data.map((item) {
          final decoded = decodeItem(item);
          if (!ids.add(idOf(decoded))) throw invalid;
          return decoded;
        }).toList();
      },
    );
    return PagedResult(items: result.data, meta: result.meta);
  }

  /// 发送私信消息（文本/媒体附件/引用回复），在发送前校验内容与媒体合法性，并在收到回执后核对媒体顺序与内容一致。
  Future<V2DirectMessage> sendDirectMessage({
    required int conversationId,
    String content = '',
    List<int> mediaIds = const [],
    int? replyToMessageId,
    CancelToken? cancelToken,
  }) {
    final text = content.trim();
    final ids = List<int>.of(mediaIds);
    // 前置拦截空消息、非法 UTF-8/长度、超限或重复媒体 ID 以及非法引用 ID。
    if ((text.isEmpty && ids.isEmpty) ||
        !validDirectMessageContent(text) ||
        ids.length > directMessageMaxMedia ||
        !ids.every(_safeId) ||
        ids.toSet().length != ids.length ||
        (replyToMessageId != null && !_safeId(replyToMessageId))) {
      throw const FormatException('Invalid direct message input');
    }
    return _client.requestData<V2DirectMessage>(
      _directMessagesPath(conversationId),
      method: 'POST',
      data: {
        if (text.isNotEmpty) 'content': text,
        if (ids.isNotEmpty) 'media_ids': ids,
        if (replyToMessageId != null) 'reply_to_message_id': replyToMessageId,
      },
      cancelToken: cancelToken,
      decode: (data) {
        final receipt = _decodeDirectMessage(
          data,
          conversationId,
          requireTimestamp: false,
        );
        // 校验回执内容、附件顺序和引用目标与发送请求严格一致。
        if (receipt.content != text ||
            receipt.media.length != ids.length ||
            !receipt.media.indexed.every(
              (entry) => entry.$2.mediaId == ids[entry.$1],
            ) ||
            (receipt.replyTo != null &&
                receipt.replyTo!.messageId != replyToMessageId)) {
          throw const FormatException('Invalid direct message response');
        }
        return receipt;
      },
    );
  }

  /// 获取单条私信消息详情（常用于实时事件补齐或单条刷新）。
  Future<V2DirectMessage> getDirectMessage({
    required int conversationId,
    required int messageId,
    CancelToken? cancelToken,
  }) => _client.requestData(
    _directMessagePath(conversationId, messageId),
    cancelToken: cancelToken,
    decode: (data) =>
        _decodeDirectMessage(data, conversationId, messageId: messageId),
  );

  /// 添加或取消私信消息的表情反应，并在回执中核对当前用户的最终表态状态。
  Future<V2DirectMessage> setDirectMessageReaction({
    required int conversationId,
    required int messageId,
    required String emoji,
    required bool reacted,
    CancelToken? cancelToken,
  }) {
    final symbol = emoji.trim();
    if (!validDirectMessageEmoji(symbol)) {
      throw const FormatException('Invalid direct message emoji');
    }
    return _client.requestData(
      '${_directMessagePath(conversationId, messageId)}/reactions',
      method: reacted ? 'POST' : 'DELETE',
      data: {'emoji': symbol},
      cancelToken: cancelToken,
      decode: (data) {
        final message = _decodeDirectMessage(
          data,
          conversationId,
          messageId: messageId,
        );
        final confirmed = message.reactions.any(
          (item) => item.emoji == symbol && item.reactedByMe,
        );
        if (confirmed != reacted) {
          throw const FormatException('Invalid direct reaction receipt');
        }
        return message;
      },
    );
  }

  /// 校验 `conversationId` 并拼接私信消息集合路径。
  String _directMessagesPath(int conversationId) {
    if (!_safeId(conversationId)) {
      throw const FormatException('Invalid direct conversation ID');
    }
    return '${ApiPaths.chatDirectConversations}/$conversationId/messages';
  }

  /// 校验 `messageId` 并拼接单条私信消息路径。
  String _directMessagePath(int conversationId, int messageId) {
    if (!_safeId(messageId)) {
      throw const FormatException('Invalid direct message ID');
    }
    return '${_directMessagesPath(conversationId)}/$messageId';
  }

  /// 校验并解码单条私信消息，确保会话归属、发送者 ID、未删除标记及必要时间戳均合法。
  V2DirectMessage _decodeDirectMessage(
    Object? raw,
    int conversationId, {
    int? messageId,
    bool requireTimestamp = true,
  }) {
    final message = toMap(raw);
    if (!_safeId(message['message_id']) ||
        (messageId != null && message['message_id'] != messageId) ||
        message['conversation_id'] is! int ||
        message['conversation_id'] != conversationId ||
        !_safeId(toMap(message['author'])['user_id']) ||
        message['is_deleted'] != false ||
        message['content'] is! String ||
        (requireTimestamp && message['created_at'] is! String)) {
      throw const FormatException('Invalid direct message response');
    }
    return V2DirectMessage.fromJson(message);
  }

  /// 删除指定私信消息，并确认服务端回执 `data` 为 `null`。
  Future<void> deleteDirectMessage({
    required int conversationId,
    required int messageId,
  }) async {
    await _client.request<void>(
      _directMessagePath(conversationId, messageId),
      method: 'DELETE',
      decode: (data) {
        if (data != null) {
          throw const FormatException('Invalid direct message delete receipt');
        }
      },
    );
  }

  /// 判断值是否为 JS 安全范围内的正整数 ID（`1..2^53-1`）。
  bool _safeId(Object? value) =>
      value is int && value > 0 && value <= 9007199254740991;
}
