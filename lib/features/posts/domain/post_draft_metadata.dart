import 'dart:convert';

import 'package:crypto/crypto.dart';

import 'post_models.dart';

typedef DiscussionReply = ({int id, int postId, String content});
typedef DiscussionSource = ({int id, String visibility, String content});

typedef DiscussionAnchor = ({
  String sourceType,
  int postId,
  int? groupId,
  String visibility,
  String snapshotDigest,
});

class DiscussionReview {
  const DiscussionReview({
    required this.text,
    required this.verify,
    required this.anchor,
  });

  final DiscussionAnchor anchor;

  final String text;
  final Future<bool> Function() verify;
}

Future<DiscussionReview?> prepareDiscussion({
  int? groupId,
  required int postId,
  required Set<int> seen,
  required Future<List<DiscussionReply>> Function() readComments,
  required Future<DiscussionSource> Function() readPost,
  required bool Function() current,
  required bool Function() sameSource,
}) async {
  final remaining = {...seen};
  final rows = remaining.isEmpty
      ? const <DiscussionReply>[]
      : await readComments();
  if (!current()) return null;
  final post = await readPost();
  if (!current()) return null;
  final included = <DiscussionReply>[];
  final text = discussionTextDraft(
    postId: postId,
    visibility: post.visibility,
    content: post.content,
    comments: rows.where(
      (row) => row.postId == postId && remaining.remove(row.id),
    ),
    included: included,
  );
  if (post.id != postId || text.isEmpty) {
    throw const FormatException('Discussion is unavailable');
  }

  // A new comment with identical text cannot replace a removed source.
  final snapshot = jsonEncode([
    groupId,
    postId,
    post.content,
    [for (final row in included) [row.id, row.content]],
  ]);
  return DiscussionReview(
    anchor: (
      sourceType: groupId == null ? 'post' : 'group_post',
      postId: postId,
      groupId: groupId,
      visibility: post.visibility,
      snapshotDigest: sha256.convert(utf8.encode(snapshot)).toString(),
    ),
    text: text,
    verify: () async {
      try {
        if (!sameSource()) return false;
        if (included.isNotEmpty) {
          final visible = await readComments();
          if (!sameSource()) return false;
          for (final row in included) {
            final matches = visible.where(
              (item) => item.postId == postId && item.id == row.id,
            );
            if (matches.length != 1 || matches.single != row) return false;
          }
        }
        final fresh = await readPost();
        return sameSource() && fresh == post;
      } on Exception {
        // A revoked membership or failed refresh cannot authorize the snapshot.
        return false;
      }
    },
  );
}

String discussionSummaryDraft(V2Post post, Iterable<V2Comment> comments) =>
    discussionTextDraft(
      postId: post.postId,
      visibility: post.visibility,
      content: post.content,
      comments: comments.map(
        (comment) => (
          id: comment.commentId,
          postId: comment.postId,
          content: comment.content,
        ),
      ),
    );

String discussionTextDraft({
  required int postId,
  required String visibility,
  required String content,
  required Iterable<DiscussionReply> comments,
  List<DiscussionReply>? included,
}) {
  final body = content.trim();
  if (visibility != 'public' || body.isEmpty) return '';
  var bytes = utf8.encode(body).length;
  if (bytes > 16384) return '';
  final parts = [body];
  for (final comment in comments) {
    if (parts.length > 20) break;
    final text = comment.content.trim();
    if (comment.postId != postId || text.isEmpty) continue;
    final size = 2 + utf8.encode(text).length;
    if (bytes + size > 16384) break;
    parts.add(text);
    included?.add(comment);
    bytes += size;
  }
  return parts.join('\n\n');
}

const maxDraftTags = 8;

List<String> draftTagNames({
  required String content,
  required String tags,
  Iterable<String> imageTags = const [],
}) {
  return _uniqueTags([
    ..._extractHashTags(content),
    ..._splitManualTags(tags),
    ...imageTags,
  ]).take(maxDraftTags).toList(growable: false);
}

List<String> _extractHashTags(String value) {
  return RegExp(r'#([\p{L}\p{N}_]+)', unicode: true)
      .allMatches(value)
      .map((match) => _normalizeTag(match.group(1) ?? ''))
      .where((tag) => tag.isNotEmpty)
      .toList(growable: false);
}

List<String> _splitManualTags(String value) {
  return value
      .split(RegExp(r'[\s,，]+'))
      .map(_normalizeTag)
      .where((tag) => tag.isNotEmpty)
      .toList(growable: false);
}

List<String> _uniqueTags(Iterable<String> tags) {
  final seen = <String>{};
  final result = <String>[];
  for (final tag in tags) {
    if (seen.add(tag.toLowerCase())) result.add(tag);
  }
  return result;
}

String _normalizeTag(String value) {
  final normalized = value
      .trim()
      .replaceFirst(RegExp(r'^#+'), '')
      .toLowerCase();
  if (normalized.length <= 32) return normalized;
  return normalized.substring(0, 32);
}
