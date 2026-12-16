// 帖子领域核心不可变实体模型：定义媒体附件 `V2MediaAsset`、互动统计 `V2PostStats`、
// 作者分析 `V2PostAnalytics`、浏览者交互态 `V2ViewerPostState`、帖子主体 `V2Post`、
// 评论 `V2Comment` 以及话题标签统计与条目模型，供数据层反序列化与表现层渲染共享。

import '../../../core/constants/api_paths.dart';
import '../../../core/utils/json_utils.dart';
import '../../media/domain/b13_media_multipart.dart';
import '../../users/domain/user_models.dart';
import 'post_markdown.dart';
import 'post_poll.dart';

/// 帖子附带的媒体资源（图片或视频），封装鉴权私有路径识别、BlurHash 占位与多尺寸变体。
class V2MediaAsset {
  V2MediaAsset({
    required this.mediaId,
    required this.mediaType,
    required this.fileName,
    required this.publicUrl,
    required this.fileSize,
    required this.mimeType,
    this.width,
    this.height,
    this.duration,
    this.thumbnailUrl,
    this.altText,
    this.description,
    required this.status,
    required this.createdAt,
    this.blurhash,
    this.variants,
  });

  final int mediaId;
  final String mediaType;
  final String fileName;
  final String publicUrl;
  final int fileSize;
  final String mimeType;
  final int? width;
  final int? height;
  final double? duration;
  final String? thumbnailUrl;
  final String? altText;
  final String? description;
  final String status;
  final String createdAt;
  final String? blurhash;
  final MediaVariants? variants;

  /// 判断当前媒体是否为视频类型（兼容 `mediaType` 与 MIME 前缀两种判定）。
  bool get isVideo => mediaType == 'video' || mimeType.startsWith('video/');

  /// 若资源通过需要鉴权的受保护内容端点提供服务，返回规范相对路径；否则返回 `null`。
  String? get privateContentPath {
    if (mediaId <= 0 || mediaId > 9007199254740991) return null;
    final path = '${ApiPaths.media}/$mediaId/content';
    return publicUrl == path ? path : null;
  }

  /// 判断 URL 是否落入后端媒体路由前缀（含畸形写法），防止受保护路由被直接交给公开图片加载器。
  /// Keeps malformed forms of the authenticated route out of public image UI.
  bool get usesContentRoute {
    final uri = Uri.tryParse(publicUrl.trim());
    if (uri == null) return false;
    final path = uri.normalizePath().pathSegments.join('/');
    return path.startsWith('${ApiPaths.media.substring(1)}/');
  }

  /// 反序列化媒体对象：兼容整型/纯数字字符串 ID，并在私有媒体上禁用明文 BlurHash 与公开变体。
  factory V2MediaAsset.fromJson(Map<String, dynamic> json) {
    // 兼容服务端以数字或十进制字符串形式返回的 media_id。
    final mediaId = switch (json['media_id']) {
      int id => id,
      String id when RegExp(r'^[1-9][0-9]*$').hasMatch(id) =>
        int.tryParse(id) ?? 0,
      _ => 0,
    };
    final publicUrl = toStr(json['public_url']);
    final thumbnailUrl = toStrOrNull(json['thumbnail_url']);
    final isPrivate = _isPrivateUrl(mediaId, publicUrl);
    final rawBlurHash = toStrOrNull(json['blurhash']);
    return V2MediaAsset(
      mediaId: mediaId,
      mediaType: toStr(json['media_type']),
      fileName: toStr(json['file_name']),
      publicUrl: publicUrl,
      fileSize: toInt(json['file_size']) ?? 0,
      mimeType: toStr(json['mime_type']),
      width: toInt(json['width']),
      height: toInt(json['height']),
      duration: toDouble(json['duration']),
      thumbnailUrl: thumbnailUrl,
      altText: toStrOrNull(json['alt_text']),
      description: toStrOrNull(json['description']),
      status: toStr(json['status'], defaultValue: 'active'),
      createdAt: toStr(json['created_at']),
      // 私有媒体不得透出未鉴权缩略图占位，仅对公开且格式合法的 BlurHash 放行。
      blurhash: !isPrivate && isValidMediaBlurHash(rawBlurHash)
          ? rawBlurHash
          : null,
      variants: MediaVariants.tryParse(
        json['variants'],
        thumbnailUrl: thumbnailUrl,
        publicUrl: publicUrl,
        isPrivate: isPrivate,
        requireMatchingThumbnail: true,
      ),
    );
  }

  /// 综合标准私有路径与规范化路径前缀判断媒体是否需要鉴权访问。
  static bool _isPrivateUrl(int mediaId, String publicUrl) {
    if (mediaId > 0 && publicUrl == '${ApiPaths.media}/$mediaId/content') {
      return true;
    }
    final uri = Uri.tryParse(publicUrl.trim());
    if (uri == null) return false;
    final path = uri.normalizePath().pathSegments.join('/');
    return path.startsWith('${ApiPaths.media.substring(1)}/');
  }
}

/// 帖子基础互动计数器快照，用于卡片展示与本地乐观更新。
class V2PostStats {
  V2PostStats({
    required this.likesCount,
    required this.commentsCount,
    required this.repliesCount,
    required this.retweetsCount,
    required this.viewsCount,
    required this.engagementScore,
  });

  final int likesCount;
  final int commentsCount;
  final int repliesCount;
  final int retweetsCount;
  final int viewsCount;
  final double engagementScore;

  factory V2PostStats.fromJson(Map<String, dynamic> json) {
    return V2PostStats(
      likesCount: toInt(json['likes_count']) ?? 0,
      commentsCount: toInt(json['comments_count']) ?? 0,
      repliesCount: toInt(json['replies_count']) ?? 0,
      retweetsCount: toInt(json['retweets_count']) ?? 0,
      viewsCount: toInt(json['views_count']) ?? 0,
      engagementScore: toDouble(json['engagement_score']) ?? 0,
    );
  }

  V2PostStats copyWith({
    int? likesCount,
    int? commentsCount,
    int? repliesCount,
    int? retweetsCount,
    int? viewsCount,
    double? engagementScore,
  }) {
    return V2PostStats(
      likesCount: likesCount ?? this.likesCount,
      commentsCount: commentsCount ?? this.commentsCount,
      repliesCount: repliesCount ?? this.repliesCount,
      retweetsCount: retweetsCount ?? this.retweetsCount,
      viewsCount: viewsCount ?? this.viewsCount,
      engagementScore: engagementScore ?? this.engagementScore,
    );
  }
}

/// 帖子数据分析详情（包含曝光、互动量、综合互动分与点赞率），对数值字段执行严格有限性校验。
class V2PostAnalytics {
  V2PostAnalytics({
    required this.postId,
    required this.viewsCount,
    required this.likesCount,
    required this.commentsCount,
    required this.repliesCount,
    required this.retweetsCount,
    required this.engagementScore,
    required this.likeRate,
  });

  final int postId;
  final int viewsCount;
  final int likesCount;
  final int commentsCount;
  final int repliesCount;
  final int retweetsCount;
  final double engagementScore;
  final double likeRate;

  /// 严格解析分析响应：拒绝 `NaN`/无穷大、负数或非整数字段，避免图表/百分比计算异常。
  factory V2PostAnalytics.fromJson(Map<String, dynamic> json) {
    num number(String field) {
      final value = json[field];
      if (value is! num || !value.isFinite) {
        throw const FormatException('Invalid post analytics');
      }
      return value;
    }

    int integer(String field, {int minimum = 0}) {
      final value = number(field);
      if (value < minimum ||
          value > 9007199254740991 ||
          value != value.truncateToDouble()) {
        throw const FormatException('Invalid post analytics');
      }
      return value.toInt();
    }

    return V2PostAnalytics(
      postId: integer('post_id', minimum: 1),
      viewsCount: integer('views_count'),
      likesCount: integer('likes_count'),
      commentsCount: integer('comments_count'),
      repliesCount: integer('replies_count'),
      retweetsCount: integer('retweets_count'),
      engagementScore: number('engagement_score').toDouble(),
      likeRate: number('like_rate').toDouble(),
    );
  }
}

/// 当前登录用户针对某条帖子的交互态与操作权限标记。
class V2ViewerPostState {
  V2ViewerPostState({
    required this.isLiked,
    required this.isBookmarked,
    required this.canDelete,
  });

  final bool isLiked;
  final bool isBookmarked;
  final bool canDelete;

  factory V2ViewerPostState.fromJson(Map<String, dynamic> json) {
    return V2ViewerPostState(
      isLiked: toBool(json['is_liked']),
      isBookmarked: toBool(json['is_bookmarked']),
      canDelete: toBool(json['can_delete']),
    );
  }

  V2ViewerPostState copyWith({
    bool? isLiked,
    bool? isBookmarked,
    bool? canDelete,
  }) {
    return V2ViewerPostState(
      isLiked: isLiked ?? this.isLiked,
      isBookmarked: isBookmarked ?? this.isBookmarked,
      canDelete: canDelete ?? this.canDelete,
    );
  }
}

/// 帖子核心实体，聚合正文、Markdown、投票、媒体、标签、提及用户、互动统计及浏览者状态。
class V2Post {
  V2Post({
    required this.postId,
    required this.author,
    required this.content,
    required this.postType,
    required this.visibility,
    required this.language,
    required this.location,
    this.replyToPostId,
    this.repostOfPostId,
    this.quotedPostId,
    this.poll,
    this.markdown,
    required this.media,
    required this.tags,
    required this.mentions,
    required this.stats,
    required this.viewerState,
    required this.createdAt,
    required this.updatedAt,
  });

  final int postId;
  final V2PublicUser author;
  final String content;
  final String postType;
  final String visibility;
  final String language;
  final String location;
  final int? replyToPostId;
  final int? repostOfPostId;
  final int? quotedPostId;
  final V2PostPoll? poll;
  final String? markdown;
  final List<V2MediaAsset> media;
  final List<String> tags;
  final List<V2PublicUser> mentions;
  final V2PostStats stats;
  final V2ViewerPostState viewerState;
  final String createdAt;
  final String updatedAt;

  factory V2Post.fromJson(Map<String, dynamic> json) {
    return V2Post(
      postId: toInt(json['post_id']) ?? 0,
      author: V2PublicUser.fromJson(toMap(json['author'])),
      content: toStr(json['content']),
      postType: toStr(json['post_type'], defaultValue: 'normal'),
      visibility: toStr(json['visibility'], defaultValue: 'public'),
      language: toStr(json['language']),
      location: toStr(json['location']),
      replyToPostId: toInt(json['reply_to_post_id']),
      repostOfPostId: toInt(json['repost_of_post_id']),
      quotedPostId: toInt(json['quoted_post_id']),
      poll: V2PostPoll.optional(json['poll']),
      markdown: readPostMarkdown(json['markdown']),
      media: toList(json['media'], (e) => V2MediaAsset.fromJson(toMap(e))),
      tags: toList(json['tags'], (e) => toStr(e)),
      mentions: toList(
        json['mentions'],
        (e) => V2PublicUser.fromJson(toMap(e)),
      ),
      stats: V2PostStats.fromJson(toMap(json['stats'])),
      viewerState: V2ViewerPostState.fromJson(toMap(json['viewer_state'])),
      createdAt: toStr(json['created_at']),
      updatedAt: toStr(json['updated_at']),
    );
  }

  /// 返回仅替换 `stats` 或 `viewerState` 的新帖子实例（常用于点赞/收藏乐观或回执更新）。
  V2Post copyWith({V2PostStats? stats, V2ViewerPostState? viewerState}) {
    return V2Post(
      postId: postId,
      author: author,
      content: content,
      postType: postType,
      visibility: visibility,
      language: language,
      location: location,
      replyToPostId: replyToPostId,
      repostOfPostId: repostOfPostId,
      quotedPostId: quotedPostId,
      poll: poll,
      markdown: markdown,
      media: media,
      tags: tags,
      mentions: mentions,
      stats: stats ?? this.stats,
      viewerState: viewerState ?? this.viewerState,
      createdAt: createdAt,
      updatedAt: updatedAt,
    );
  }
}

/// 评论点赞状态二元组，供 `PostsApi` 回执与 `V2Comment.withLikeState` 复用。
typedef CommentLikeState = ({bool isLiked, int likesCount});

/// 帖子评论实体，支持通过 `parentCommentId` 与 `rootCommentId` 表达嵌套回复关系。
class V2Comment {
  V2Comment({
    required this.commentId,
    required this.postId,
    required this.author,
    this.parentCommentId,
    this.rootCommentId,
    required this.content,
    required this.likesCount,
    required this.repliesCount,
    required this.isLiked,
    required this.canDelete,
    required this.createdAt,
    required this.updatedAt,
  });

  final int commentId;
  final int postId;
  final V2PublicUser author;
  final int? parentCommentId;
  final int? rootCommentId;
  final String content;
  final int likesCount;
  final int repliesCount;
  final bool isLiked;
  final bool canDelete;
  final String createdAt;
  final String updatedAt;

  /// 应用最新的评论点赞状态回执，返回不可变副本。
  V2Comment withLikeState(CommentLikeState state) => V2Comment(
    commentId: commentId,
    postId: postId,
    author: author,
    parentCommentId: parentCommentId,
    rootCommentId: rootCommentId,
    content: content,
    likesCount: state.likesCount,
    repliesCount: repliesCount,
    isLiked: state.isLiked,
    canDelete: canDelete,
    createdAt: createdAt,
    updatedAt: updatedAt,
  );

  factory V2Comment.fromJson(Map<String, dynamic> json) {
    final stats = toMap(json['stats']);
    final viewer = toMap(json['viewer_state']);
    return V2Comment(
      commentId: toInt(json['comment_id']) ?? 0,
      postId: toInt(json['post_id']) ?? 0,
      author: V2PublicUser.fromJson(toMap(json['author'])),
      parentCommentId: toInt(json['parent_comment_id']),
      rootCommentId: toInt(json['root_comment_id']),
      content: toStr(json['content']),
      likesCount: toInt(stats['likes_count']) ?? 0,
      repliesCount: toInt(stats['replies_count']) ?? 0,
      isLiked: toBool(viewer['is_liked']),
      canDelete: toBool(viewer['can_delete']),
      createdAt: toStr(json['created_at']),
      updatedAt: toStr(json['updated_at']),
    );
  }
}

/// 话题标签维度汇总统计，用于话题页顶部数据概览展示。
class V2TagAnalytics {
  V2TagAnalytics.fromJson(Map<String, dynamic> json)
    : totalPosts = toInt(json['total_posts']) ?? 0,
      totalAuthors = toInt(json['total_authors']) ?? 0,
      totalViews = toInt(json['total_views']) ?? 0,
      totalLikes = toInt(json['total_likes']) ?? 0,
      engagementScore = toDouble(json['engagement_score']) ?? 0;

  final int totalPosts;
  final int totalAuthors;
  final int totalViews;
  final int totalLikes;
  final double engagementScore;
}

/// 话题标签摘要项，用于热门标签推荐与编辑器标签自动补全。
class V2TagItem {
  V2TagItem({
    required this.tagId,
    required this.name,
    this.postsCount,
    this.followersCount,
  });

  final int tagId;
  final String name;
  final int? postsCount;
  final int? followersCount;

  factory V2TagItem.fromJson(Map<String, dynamic> json) {
    return V2TagItem(
      tagId: toInt(json['tag_id']) ?? 0,
      name: toStr(json['name']),
      postsCount: toInt(json['posts_count']),
      followersCount: toInt(json['followers_count']),
    );
  }
}
