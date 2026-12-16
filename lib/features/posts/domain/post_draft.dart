// 云端帖子草稿领域模型：定义草稿生命周期状态 `PostDraftStatus`、可序列化草稿载荷
// `V2PostDraftInput`（兼容公共帖子与圈子帖子两种结构）及服务端持久化实体 `V2PostDraft`。
// 上游供发帖编辑器与草稿箱界面使用，下游对接 `PostDraftsApi`。

import 'dart:convert';

import '../../../core/utils/json_utils.dart';
import 'post_markdown.dart';
import 'post_poll.dart';

/// 云端草稿生命周期状态：普通草稿、已定时、定时发布失败、已发布。
enum PostDraftStatus { draft, scheduled, failed, published }

/// 可保存与发布的帖子草稿载荷。
///
/// 通过 `groupId == null` 区分公共时间线帖子（使用 `visibility`/`mediaIds`/`tags`/`location`）
/// 与圈子帖子（使用 `mediaUrls`/`announcement`）。
class V2PostDraftInput {
  const V2PostDraftInput({
    this.groupId,
    required this.content,
    this.visibility = 'public',
    this.mediaIds = const [],
    this.tags = const [],
    this.mentionUserIds = const [],
    this.location = '',
    this.mediaUrls = const [],
    this.announcement = false,
    this.poll,
    this.markdown,
  });

  /// 目标圈子 ID；为 `null` 时表示公共帖子草稿。
  final int? groupId;
  final String content;
  final String visibility;
  final List<int> mediaIds;
  final List<String> tags;
  final List<int> mentionUserIds;
  final String location;
  final List<String> mediaUrls;
  final bool announcement;
  final V2CreatePostPoll? poll;
  final String? markdown;

  /// 是否满足保存为云端草稿的基础长度与结构约束（允许正文为空以便先暂存，但投票选项必须合法）。
  bool get canSave =>
      utf8.encode(content).length <= 4000 &&
      utf8.encode(location).length <= 100 &&
      (markdown == null || isValidPostMarkdown(markdown!)) &&
      (poll?.hasValidOptions ?? true);

  /// 是否满足立即发布或定时发布条件：在 `canSave` 基础上要求投票截止时间合法，
  /// 且正文非空（或公共帖子至少包含已上传媒体）。
  bool get canPublish =>
      canSave &&
      (poll?.isValid ?? true) &&
      (content.trim().isNotEmpty || (groupId == null && mediaIds.isNotEmpty));

  /// 按公共/圈子作用域条件序列化为 API 请求体，避免发送目标作用域不支持的字段。
  Map<String, Object?> toJson() => {
    'group_id': groupId,
    'content': content,
    if (groupId == null) ...{
      'visibility': visibility,
      if (mediaIds.isNotEmpty) 'media_ids': mediaIds,
      if (tags.isNotEmpty) 'tag_names': tags,
      if (mentionUserIds.isNotEmpty) 'mention_user_ids': mentionUserIds,
      if (location.isNotEmpty) 'location': location,
    } else ...{
      if (mediaUrls.isNotEmpty) 'media_urls': mediaUrls,
      'is_announcement': announcement,
    },
    if (poll != null) 'poll': poll!.toJson(),
    if (markdown != null) 'markdown': markdown,
  };

  /// 通过比较序列化后的规范 JSON 字符串判断两份草稿载荷是否完全等价（用于脏状态检测）。
  bool matches(V2PostDraftInput other) =>
      jsonEncode(toJson()) == jsonEncode(other.toJson());

  /// 严格反序列化草稿载荷，校验关键字段类型、数组元素类型、Markdown 与投票结构。
  factory V2PostDraftInput.fromJson(Map<String, dynamic> data) {
    final group = data['group_id'];
    final content = data['content'];
    if (!data.containsKey('group_id') ||
        (group != null && !V2PostDraft.validId(group)) ||
        content is! String) {
      throw const FormatException('Invalid post draft payload');
    }

    // 强类型读取列表字段，若元素类型混杂则立即抛出 FormatException，避免运行时转型失败。
    List<T> values<T>(String key) {
      final value = data[key];
      if (value == null) return <T>[];
      if (value is! List || value.any((item) => item is! T)) {
        throw const FormatException('Invalid post draft field');
      }
      return List<T>.unmodifiable(value.cast<T>());
    }

    final rawPoll = data['poll'];
    final markdown = readPostMarkdown(data['markdown']);
    // 服务端显式返回了 markdown 字段但未通过客户端合法性校验时拒绝静默丢弃。
    if (data['markdown'] != null && markdown == null) {
      throw const FormatException('Invalid post draft Markdown');
    }
    V2CreatePostPoll? poll;
    if (rawPoll != null) {
      final input = toMap(rawPoll);
      final deadline = toDateTime(input['closes_at']);
      final multiple = input['multiple'];
      final options = input['options'];
      if (deadline == null ||
          multiple is! bool ||
          options is! List ||
          options.any((item) => item is! String)) {
        throw const FormatException('Invalid post draft poll');
      }
      poll = V2CreatePostPoll(
        options: List<String>.unmodifiable(options.cast<String>()),
        multiple: multiple,
        closesAt: deadline,
      );
    }

    return V2PostDraftInput(
      groupId: group as int?,
      content: content,
      visibility: toStr(data['visibility'], defaultValue: 'public'),
      mediaIds: values<int>('media_ids'),
      tags: values<String>('tag_names'),
      mentionUserIds: values<int>('mention_user_ids'),
      location: toStr(data['location']),
      mediaUrls: values<String>('media_urls'),
      announcement: toBool(data['is_announcement']),
      poll: poll,
      markdown: markdown,
    );
  }
}

/// 服务端持久化的云端草稿实体，封装草稿 ID、载荷、发布状态及定时/失败元数据。
class V2PostDraft {
  const V2PostDraft({
    required this.id,
    required this.payload,
    required this.status,
    required this.scheduledAt,
    required this.publishedPostId,
    required this.lastError,
    required this.updatedAt,
  });

  final int id;
  final V2PostDraftInput payload;
  final PostDraftStatus status;
  /// 定时发布时间（`scheduled` 状态下非空）。
  final DateTime? scheduledAt;
  /// 已发布生成的帖子 ID（`published` 状态下非空）。
  final int? publishedPostId;
  /// 上次定时发布失败的原因码（仅允许 `permission_denied` 或 `content_unavailable`）。
  final String? lastError;
  final DateTime updatedAt;

  /// 校验是否为 JS 安全正整数 ID（`1..9007199254740991`）。
  static bool validId(Object? id) =>
      id is int && id > 0 && id <= 9007199254740991;

  /// 反序列化服务端草稿响应，并交叉校验状态机不变量（定时态必有时间、已发布态必有帖子 ID、错误码受白名单约束）。
  factory V2PostDraft.fromJson(Map<String, dynamic> data) {
    final id = data['draft_id'];
    final status = PostDraftStatus.values.asNameMap()[data['status']];
    final updated = toDateTime(data['updated_at']);
    final scheduled = toDateTime(data['scheduled_at']);
    final postId = data['published_post_id'];
    final error = data['last_error'];
    if (!validId(id) ||
        status == null ||
        updated == null ||
        (status == PostDraftStatus.scheduled && scheduled == null) ||
        (status == PostDraftStatus.published && !validId(postId)) ||
        (postId != null && !validId(postId)) ||
        (error != null &&
            error != 'permission_denied' &&
            error != 'content_unavailable')) {
      throw const FormatException('Invalid post draft response');
    }
    return V2PostDraft(
      id: id as int,
      payload: V2PostDraftInput.fromJson(toMap(data['payload'])),
      status: status,
      scheduledAt: scheduled,
      publishedPostId: postId as int?,
      lastError: error as String?,
      updatedAt: updated,
    );
  }
}
