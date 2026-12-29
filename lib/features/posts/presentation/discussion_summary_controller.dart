part of 'post_detail_screen.dart';

mixin _DiscussionSummaryController on _PostDetailController {
  bool _summaryPending = false;

  Future<void> _openDiscussionSummary() async {
    final post = _post;
    if (!_active ||
        post == null ||
        post.postId != widget.postId ||
        post.visibility != 'public' ||
        _summaryPending ||
        widget.commentId != null ||
        !requireAuthenticatedAction(context, ref)) {
      return;
    }
    final store = ref.read(tokenStoreProvider);
    final revision = store.revision;
    final load = _loadRevision;
    final api = ref.read(postsApiProvider);
    bool sameSource() =>
        _active &&
        _loadRevision == load &&
        widget.postId == post.postId &&
        widget.commentId == null &&
        !store.isSessionChanging &&
        store.revision == revision &&
        identical(api, ref.read(postsApiProvider));
    bool current() => sameSource() && ModalRoute.of(context)?.isCurrent == true;
    if (!current()) return;
    final seen = _comments
        .where((comment) => comment.postId == post.postId)
        .map((comment) => comment.commentId)
        .toSet();
    setState(() => _summaryPending = true);
    try {
      final review = await prepareDiscussion(
        postId: post.postId,
        seen: seen,
        current: current,
        sameSource: sameSource,
        readComments: () async {
          final page = await api.getComments(post.postId, page: 1, size: 20);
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
          final updated = await api.getPost(post.postId);
          return (
            id: updated.postId,
            visibility: updated.visibility,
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
      ).t('ai.writing.summary_unavailable');
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(message)));
    } finally {
      if (mounted) setState(() => _summaryPending = false);
    }
  }
}
