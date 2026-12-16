// 聊天模块 v2 领域模型定义与私信内容安全校验规则。
// 包含群组、群成员、频道、频道消息、引用摘要、表情反应汇总、私信会话、私信消息及私信已读状态记录。
// 由 `ChatApi`、`B22ChatDiscoveryApi` 反序列化生成，并直接服务于聊天列表与消息展示层。

import 'dart:convert';

import '../../../core/utils/json_utils.dart';
import '../../posts/domain/post_models.dart';
import '../../users/domain/user_models.dart';

/// 聊天群组摘要模型，聚合基础资料、未读计数及当前用户的群内权限。
class V2ChatGroup {
  V2ChatGroup({
    required this.groupId,
    required this.name,
    this.avatarUrl,
    required this.memberCount,
    required this.channelCount,
    required this.unreadCount,
    required this.role,
    required this.canManage,
  });

  final int groupId;
  final String name;
  final String? avatarUrl;
  final int memberCount;
  final int channelCount;
  final int unreadCount;
  /// 当前用户在群内的成员角色（如 `owner`/`admin`/`member`）。
  final String role;
  /// 当前用户是否拥有创建/管理该群组频道的权限。
  final bool canManage;

  /// 从服务端群组 JSON 构造模型，角色与管理权限从嵌套 `membership` 对象中提取。
  factory V2ChatGroup.fromJson(Map<String, dynamic> json) {
    final membership = toMap(json['membership']);
    return V2ChatGroup(
      groupId: toInt(json['group_id']) ?? 0,
      name: toStr(json['name']),
      avatarUrl: toStrOrNull(json['avatar_url']),
      memberCount: toInt(json['member_count']) ?? 0,
      channelCount: toInt(json['channel_count']) ?? 0,
      unreadCount: toInt(json['unread_count']) ?? 0,
      role: toStr(membership['role'], defaultValue: 'member'),
      canManage: toBool(membership['can_manage']),
    );
  }
}

/// 群成员列表项模型，记录成员身份、审核状态与在线/最近离线时间。
class V2ChatMember {
  /// 解析群成员 JSON；仅当成员处于 `offline` 状态时解析 `last_seen_at`，在线时置空避免展示过时时间。
  V2ChatMember.fromJson(Map<String, dynamic> json)
    : userId = toInt(json['user_id']) ?? 0,
      username = toStr(json['username']),
      displayName = toStr(json['display_name']),
      avatarUrl = toStrOrNull(json['avatar_url']),
      role = toStr(json['role']),
      status = toStr(json['status']),
      onlineStatus = toStr(json['online_status']),
      lastSeenAt = json['online_status'] == 'offline'
          ? DateTime.tryParse(toStr(json['last_seen_at']))
          : null;

  final int userId;
  final String username;
  final String displayName;
  final String? avatarUrl;
  final String role;
  final String status;
  final String onlineStatus;
  final DateTime? lastSeenAt;
}

/// 频道或私信会话列表中的最新一条消息预览摘要。
class V2ChatLastMessage {
  V2ChatLastMessage({
    required this.messageId,
    required this.content,
    required this.authorName,
    required this.createdAt,
  });

  final int messageId;
  final String content;
  final String authorName;
  final String createdAt;

  /// 从 JSON 构造最新消息摘要。
  factory V2ChatLastMessage.fromJson(Map<String, dynamic> json) {
    return V2ChatLastMessage(
      messageId: toInt(json['message_id']) ?? 0,
      content: toStr(json['content']),
      authorName: toStr(json['author_name']),
      createdAt: toStr(json['created_at']),
    );
  }
}

/// 群组内单个聊天频道模型，涵盖可见性、个人静音状态、未读数与管理权限。
class V2ChatChannel {
  V2ChatChannel({
    required this.channelId,
    required this.groupId,
    required this.name,
    required this.type,
    required this.category,
    required this.position,
    required this.isPrivate,
    required this.isMutedByMe,
    required this.unreadCount,
    this.lastMessage,
    required this.createdAt,
    required this.updatedAt,
    required this.canManage,
  });

  final int channelId;
  final int groupId;
  final String name;
  final String type;
  final String category;
  final int position;
  final bool isPrivate;
  final bool isMutedByMe;
  final int unreadCount;
  final V2ChatLastMessage? lastMessage;
  final String createdAt;
  final String updatedAt;
  final bool canManage;

  /// 从服务端频道 JSON 反序列化模型。
  factory V2ChatChannel.fromJson(Map<String, dynamic> json) {
    return V2ChatChannel(
      channelId: toInt(json['channel_id']) ?? 0,
      groupId: toInt(json['group_id']) ?? 0,
      name: toStr(json['name']),
      type: toStr(json['type'], defaultValue: 'text'),
      category: toStr(json['category']),
      position: toInt(json['position']) ?? 0,
      isPrivate: toBool(json['is_private']),
      isMutedByMe: toBool(json['is_muted_by_me']),
      unreadCount: toInt(json['unread_count']) ?? 0,
      lastMessage: json['last_message'] is Map<String, dynamic>
          ? V2ChatLastMessage.fromJson(
              json['last_message'] as Map<String, dynamic>,
            )
          : null,
      createdAt: toStr(json['created_at']),
      updatedAt: toStr(json['updated_at']),
      canManage: toBool(json['can_manage']),
    );
  }
}

/// 消息上单个表情反应的聚合计数以及当前用户是否已表态标记。
class V2ChatReactionSummary {
  V2ChatReactionSummary({
    required this.emoji,
    required this.count,
    required this.reactedByMe,
  });

  final String emoji;
  final int count;
  final bool reactedByMe;

  /// 从反应汇总 JSON 反序列化模型。
  factory V2ChatReactionSummary.fromJson(Map<String, dynamic> json) {
    return V2ChatReactionSummary(
      emoji: toStr(json['emoji']),
      count: toInt(json['count']) ?? 0,
      reactedByMe: toBool(json['reacted_by_me']),
    );
  }
}

/// 被回复消息的引用快照，用于在消息气泡上方展示引用条并支持跳转定位。
class V2ChatMessageReply {
  V2ChatMessageReply({
    required this.messageId,
    required this.content,
    required this.authorName,
  });

  final int messageId;
  final String content;
  final String authorName;

  /// 从引用消息 JSON 反序列化快照。
  factory V2ChatMessageReply.fromJson(Map<String, dynamic> json) {
    return V2ChatMessageReply(
      messageId: toInt(json['message_id']) ?? 0,
      content: toStr(json['content']),
      authorName: toStr(json['author_name']),
    );
  }
}

/// 群组频道消息完整实体，包含发送者信息、引用、附件、表情反应、置顶/删除态与操作权限。
class V2ChatMessage {
  V2ChatMessage({
    required this.messageId,
    required this.channelId,
    required this.groupId,
    required this.messageType,
    required this.content,
    required this.author,
    this.replyTo,
    required this.media,
    required this.reactions,
    required this.isPinned,
    required this.isDeleted,
    required this.canDelete,
    required this.canPin,
    required this.createdAt,
    required this.updatedAt,
    this.editedAt,
    this.deletedAt,
  });

  final int messageId;
  final int channelId;
  final int groupId;
  final String messageType;
  final String content;
  final V2PublicUser author;
  final V2ChatMessageReply? replyTo;
  final List<V2MediaAsset> media;
  final List<V2ChatReactionSummary> reactions;
  final bool isPinned;
  final bool isDeleted;
  final bool canDelete;
  final bool canPin;
  final String createdAt;
  final String updatedAt;
  final String? editedAt;
  final String? deletedAt;

  /// 从频道消息 JSON 反序列化完整实体。
  factory V2ChatMessage.fromJson(Map<String, dynamic> json) {
    return V2ChatMessage(
      messageId: toInt(json['message_id']) ?? 0,
      channelId: toInt(json['channel_id']) ?? 0,
      groupId: toInt(json['group_id']) ?? 0,
      messageType: toStr(json['message_type'], defaultValue: 'text'),
      content: toStr(json['content']),
      author: V2PublicUser.fromJson(toMap(json['author'])),
      replyTo: json['reply_to'] is Map<String, dynamic>
          ? V2ChatMessageReply.fromJson(
              json['reply_to'] as Map<String, dynamic>,
            )
          : null,
      media: toList(json['media'], (e) => V2MediaAsset.fromJson(toMap(e))),
      reactions: toList(
        json['reactions'],
        (e) => V2ChatReactionSummary.fromJson(toMap(e)),
      ),
      isPinned: toBool(json['is_pinned']),
      isDeleted: toBool(json['is_deleted']),
      canDelete: toBool(json['can_delete']),
      canPin: toBool(json['can_pin']),
      createdAt: toStr(json['created_at']),
      updatedAt: toStr(json['updated_at']),
      editedAt: toStrOrNull(json['edited_at']),
      deletedAt: toStrOrNull(json['deleted_at']),
    );
  }
}

/// 一对一私信会话列表项模型，记录会话对端、未读计数及最新消息预览。
class V2DirectConversation {
  V2DirectConversation({
    required this.conversationId,
    required this.participant,
    required this.unreadCount,
    this.lastMessage,
    required this.createdAt,
    required this.updatedAt,
  });

  final int conversationId;
  final V2PublicUser participant;
  final int unreadCount;
  final V2ChatLastMessage? lastMessage;
  final String createdAt;
  final String updatedAt;

  /// 从私信会话 JSON 反序列化模型。
  factory V2DirectConversation.fromJson(Map<String, dynamic> json) {
    return V2DirectConversation(
      conversationId: toInt(json['conversation_id']) ?? 0,
      participant: V2PublicUser.fromJson(toMap(json['participant'])),
      unreadCount: toInt(json['unread_count']) ?? 0,
      lastMessage: json['last_message'] is Map<String, dynamic>
          ? V2ChatLastMessage.fromJson(
              json['last_message'] as Map<String, dynamic>,
            )
          : null,
      createdAt: toStr(json['created_at']),
      updatedAt: toStr(json['updated_at']),
    );
  }
}

/// 单条私信消息允许附带的最大媒体附件数量。
const directMessageMaxMedia = 32;
/// 私信会话双端已读游标与未读计数快照。
typedef V2DirectReadStatus = ({
  int conversationId,
  int? lastReadMessageId,
  int? participantLastReadMessageId,
  int unreadCount,
});

/// 私信正文允许的最大 UTF-8 字节长度。
const directMessageMaxContentBytes = 4000;
// 拒绝 ASCII 控制字符与未配对 UTF-16 代理项，防止表情协议解析异常或注入控制码。
final _invalidDirectEmoji = RegExp(
  r'[\u0000-\u001f\u007f\uD800-\uDFFF]',
  unicode: true,
);
// 在 unicode 模式下匹配孤立代理码元，防止非法 UTF-16 文本被编码后破坏服务端校验。
final _unpairedSurrogate = RegExp(r'[\uD800-\uDFFF]', unicode: true);

/// 校验私信文本无孤立 UTF-16 代理项且 UTF-8 编码长度不超过 4000 字节。
bool validDirectMessageContent(String text) =>
    !_unpairedSurrogate.hasMatch(text) &&
    utf8.encode(text).length <= directMessageMaxContentBytes;

/// 校验私信表情反应非空、码元与字节长度均在上限内且不含控制字符或孤立代理项。
bool validDirectMessageEmoji(String emoji) =>
    emoji.isNotEmpty &&
    emoji.length <= 16 &&
    utf8.encode(emoji).length <= 32 &&
    !_invalidDirectEmoji.hasMatch(emoji);

/// 判断值是否为 JS 安全范围内的正整数 ID（`1..2^53-1`）。
bool _directId(Object? value) =>
    value is int && value > 0 && value <= 9007199254740991;

/// 一对一私信消息模型，支持附件、引用回复与表情反应汇总。
class V2DirectMessage {
  V2DirectMessage({
    required this.messageId,
    required this.conversationId,
    required this.content,
    required this.author,
    required this.isDeleted,
    required this.canDelete,
    required this.createdAt,
    required this.updatedAt,
    this.editedAt,
    this.deletedAt,
    this.replyTo,
    this.media = const [],
    this.reactions = const [],
  });

  final int messageId;
  final int conversationId;
  final String content;
  final V2PublicUser author;
  final bool isDeleted;
  final bool canDelete;
  final String createdAt;
  final String updatedAt;
  final String? editedAt;
  final String? deletedAt;
  final V2ChatMessageReply? replyTo;
  final List<V2MediaAsset> media;
  final List<V2ChatReactionSummary> reactions;

  /// 返回移除 `replyTo` 引用的副本，用于在原消息被删除后就地剥离失效引用预览。
  V2DirectMessage withoutReply() => V2DirectMessage(
    messageId: messageId,
    conversationId: conversationId,
    content: content,
    author: author,
    isDeleted: isDeleted,
    canDelete: canDelete,
    createdAt: createdAt,
    updatedAt: updatedAt,
    editedAt: editedAt,
    deletedAt: deletedAt,
    media: media,
    reactions: reactions,
  );

  /// 从私信消息 JSON 反序列化模型，并对可选的引用、私有媒体和表情反应执行严格契约校验。
  factory V2DirectMessage.fromJson(Map<String, dynamic> json) {
    return V2DirectMessage(
      messageId: toInt(json['message_id']) ?? 0,
      conversationId: toInt(json['conversation_id']) ?? 0,
      content: toStr(json['content']),
      author: V2PublicUser.fromJson(toMap(json['author'])),
      isDeleted: toBool(json['is_deleted']),
      canDelete: toBool(json['can_delete']),
      createdAt: toStr(json['created_at']),
      updatedAt: toStr(json['updated_at']),
      editedAt: toStrOrNull(json['edited_at']),
      deletedAt: toStrOrNull(json['deleted_at']),
      replyTo: json.containsKey('reply_to')
          ? _directReply(json['reply_to'], json['message_id'])
          : null,
      media: json.containsKey('media') ? _directMedia(json['media']) : const [],
      reactions: json.containsKey('reactions')
          ? _directReactions(json['reactions'])
          : const [],
    );
  }
}

/// 校验并解析私信引用对象，禁止消息自引用或缺失核心文本字段。
V2ChatMessageReply _directReply(Object? raw, Object? messageId) {
  if (raw is! Map<String, dynamic> ||
      !_directId(raw['message_id']) ||
      raw['message_id'] == messageId ||
      raw['content'] is! String ||
      raw['author_name'] is! String) {
    throw const FormatException('Invalid direct message reply');
  }
  return V2ChatMessageReply.fromJson(raw);
}

/// 校验并解析私信媒体列表，强制所有私信附件均已就绪、仅走私有内容路径、无公开缩略图且 ID 不重复。
List<V2MediaAsset> _directMedia(Object? raw) {
  const invalid = FormatException('Invalid direct message media');
  if (raw is! List<Object?> || raw.length > directMessageMaxMedia) {
    throw invalid;
  }
  final ids = <int>{};
  return List.unmodifiable(
    raw.map((item) {
      if (item is! Map<String, dynamic> || !_directId(item['media_id'])) {
        throw invalid;
      }
      final asset = V2MediaAsset.fromJson(item);
      // 私信媒体必须受鉴权保护，禁止暴露未授权公开缩略图 URL。
      if (asset.status != 'ready' ||
          asset.privateContentPath == null ||
          asset.thumbnailUrl != null ||
          !ids.add(asset.mediaId)) {
        throw invalid;
      }
      return asset;
    }),
  );
}

/// 校验并解析私信表情反应列表，要求 emoji 已去空白且合法、无重复且计数为正整数。
List<V2ChatReactionSummary> _directReactions(Object? raw) {
  const invalid = FormatException('Invalid direct message reactions');
  if (raw is! List<Object?>) throw invalid;
  final seen = <String>{};
  return List.unmodifiable(
    raw.map((item) {
      if (item is! Map<String, dynamic>) throw invalid;
      final emoji = item['emoji'];
      if (emoji is! String ||
          emoji != emoji.trim() ||
          !validDirectMessageEmoji(emoji) ||
          !_directId(item['count']) ||
          item['reacted_by_me'] is! bool ||
          !seen.add(emoji)) {
        throw invalid;
      }
      return V2ChatReactionSummary.fromJson(item);
    }),
  );
}
