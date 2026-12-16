// 群组帖子（及可选目标评论）的深链解析、通知定位提取与外部分享链接构造工具。
// 所有正整数 ID 均限制在 JavaScript 安全整数上限（2^53 - 1）内，确保跨端路由与 Web 互操作无精度损失。

/// 标识一篇群组帖子及可选定位评论的不可变链接信息。
typedef GroupPostLink = ({int groupId, int postId, int? commentId});

/// 校验单值查询参数是否为无空白、无前导零且不超过 `Number.MAX_SAFE_INTEGER` 的正整数 ID。
int? _safeId(List<String>? values) {
  if (values?.length != 1) return null;
  final raw = values!.single;
  if (raw.trim() != raw || !RegExp(r'^[1-9][0-9]{0,15}$').hasMatch(raw)) {
    return null;
  }
  final id = int.tryParse(raw);
  return id != null && id <= 9007199254740991 ? id : null;
}

/// 从路由 `uri` 的 `group`、`post` 与可选 `comment` 查询参数解析群组帖子定位。
///
/// 缺少合法的 `group` 或 `post` 参数时返回 `null`；`comment` 非法时仅忽略评论定位。
GroupPostLink? readGroupPostLink(Uri uri) {
  final query = uri.queryParametersAll;
  final groupId = _safeId(query['group']);
  final postId = _safeId(query['post']);
  if (groupId == null || postId == null) return null;
  return (
    groupId: groupId,
    postId: postId,
    commentId: _safeId(query['comment']),
  );
}

/// 将 `GroupPostLink` 转换为路由查询参数映射表。
Map<String, String> groupPostLinkQuery(GroupPostLink link) => {
  'group': '${link.groupId}',
  'post': '${link.postId}',
  if (link.commentId != null) 'comment': '${link.commentId}',
};

/// 构造应用内群组帖子详情路由字符串（`/groups/posts?group=...&post=...`）。
String groupPostLocation(GroupPostLink link) => Uri(
  path: '/groups/posts',
  queryParameters: groupPostLinkQuery(link),
).toString();

/// 根据通知字段与 `metadata` 推导群组帖子（及评论）跳转目标。
///
/// 优先从 `metadata` 读取 ID，在非评论的 `group_post` 通知中允许回退到 `resourceId`；
/// 若评论通知同时携带 `metadata['comment_id']` 与 `resourceId` 但二者冲突，则直接返回 `null` 防止跳错评论。
GroupPostLink? groupPostFromNotification({
  required bool isComment,
  required String? resourceType,
  required int? resourceId,
  required Map<String, Object?> metadata,
}) {
  int? id(Object? value) {
    if (value is String) return _safeId([value]);
    if (value is num &&
        value.isFinite &&
        value >= 1 &&
        value <= 9007199254740991 &&
        value == value.truncate()) {
      return value.toInt();
    }
    return null;
  }

  final groupId = id(metadata['group_id']);
  final postId =
      id(metadata['post_id']) ??
      (!isComment && resourceType == 'group_post' ? id(resourceId) : null);
  if (groupId == null || postId == null) return null;
  final cited = isComment ? id(metadata['comment_id']) : null;
  final resource = isComment && resourceType == 'group_comment'
      ? id(resourceId)
      : null;
  // 若通知体与资源主键各自给出了不同的评论 ID，视为不一致数据并放弃构造链接。
  if (cited != null && resource != null && cited != resource) return null;
  return (groupId: groupId, postId: postId, commentId: cited ?? resource);
}

/// 判断 `uri` 是否为合法的 Web 源地址（`http`/`https`、非空主机、无内嵌凭据且端口合法）。
bool _isWebOrigin(Uri uri) =>
    (uri.scheme == 'https' || uri.scheme == 'http') &&
    uri.host.isNotEmpty &&
    !uri.authority.contains('@') &&
    (!uri.hasPort || (uri.port > 0 && uri.port <= 65535));

/// 生成群组帖子的外部分享链接。
///
/// - 当配置了 `configuredBase` 时，校验其为干净的无查询/无片段 Web 基址并拼接 `/groups/posts?...`；
/// - 未配置基址时，在 Web 端降级使用 `browserEntry` 的同源入口并以 hash 片段承载应用内路由。
Uri? groupPostShareUrl(
  GroupPostLink link, {
  required String configuredBase,
  Uri? browserEntry,
}) {
  final base = configuredBase.trim();
  if (base.isNotEmpty) {
    final uri = Uri.tryParse(base);
    if (uri == null ||
        !_isWebOrigin(uri) ||
        uri.hasQuery ||
        uri.hasFragment ||
        RegExp(r'\s').hasMatch(base)) {
      return null;
    }
    // 去除基址路径末尾因尾部斜杠产生的空分段，再追加固定路由段。
    final path = uri.pathSegments.toList();
    while (path.isNotEmpty && path.last.isEmpty) {
      path.removeLast();
    }
    return uri.replace(
      pathSegments: [...path, 'groups', 'posts'],
      queryParameters: groupPostLinkQuery(link),
    );
  }
  // 未配置独立分享基址时，回退为当前浏览器入口地址 + `#/groups/posts?...` 片段路由。
  if (browserEntry == null || !_isWebOrigin(browserEntry)) return null;
  return Uri(
    scheme: browserEntry.scheme,
    host: browserEntry.host,
    port: browserEntry.hasPort ? browserEntry.port : null,
    pathSegments: browserEntry.pathSegments,
    fragment: groupPostLocation(link),
  );
}
