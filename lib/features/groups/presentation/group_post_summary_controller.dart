part of 'group_post_detail_screen.dart';

mixin _GroupPostSummaryController on _GroupPostDetailController {
  Future<void> _summarizeDiscussion() async {
    final group = _group;
    final post = _post;
    if (group == null ||
        post == null ||
        !_canSummarizeDiscussion ||
        _summaryPending ||
        !requireAuthenticatedAction(context, ref)) {
      return;
    }
    final store = ref.read(tokenStoreProvider);
    final revision = store.revision;
    final loadRevision = _loadRevision;
    final viewed = _commentRequest;
    final sort = _commentSort;
    final seen = _comments
        .where((comment) => comment.postId == post.postId)
        .map((comment) => comment.commentId)
        .toSet();
    final api = ref.read(groupsApiProvider);
    bool sameSource() =>
        _canSummarizeDiscussion &&
        !store.isSessionChanging &&
        store.revision == revision &&
        _loadRevision == loadRevision &&
        _commentRequest == viewed &&
        _group?.groupId == group.groupId &&
        _post?.postId == post.postId &&
        identical(api, ref.read(groupsApiProvider));
    bool current() => sameSource() && ModalRoute.of(context)?.isCurrent == true;
    if (!current()) return;
    setState(() => _summaryPending = true);
    try {
      final review = await prepareDiscussion(
        groupId: group.groupId,
        postId: post.postId,
        seen: seen,
        current: current,
        sameSource: sameSource,
        readComments: () async {
          final page = await api.comments(
            groupId: group.groupId,
            postId: post.postId,
            page: 1,
            size: 20,
            sort: sort,
          );
          return page.items
              .map(
                (comment) => (
                  id: comment.commentId,
                  postId: comment.postId,
                  content: comment.content,
                ),
              )
              .toList();
        },
        readPost: () async {
          final updated = await api.getPost(
            groupId: group.groupId,
            postId: post.postId,
          );
          if (!sameSource() || updated.groupId != group.groupId) {
            throw const FormatException('Group post is unavailable');
          }
          final visibility = await api.getGroupById(group.groupId);
          if (visibility.groupId != group.groupId ||
              visibility.isActive != 1 ||
              !visibility.membership.isMember ||
              visibility.membership.status != 'active') {
            throw const FormatException('Group is unavailable');
          }
          return (
            id: updated.postId,
            visibility: visibility.privacy,
            content: updated.content,
          );
        },
      );
      if (!current() || review == null) return;
      Navigator.of(context).push<void>(
        MaterialPageRoute<void>(
          builder: (_) =>
              AiWritingScreen(discussion: sameSource() ? review : null),
        ),
      );
    } catch (_) {
      if (!current()) return;
      final message = AppLocalizations.of(
        context,
      ).t('group.summary_unavailable');
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(message)));
    } finally {
      if (mounted) setState(() => _summaryPending = false);
    }
  }
}
