part of 'group_post_detail_screen.dart';

abstract class _GroupPostDetailController
    extends ConsumerState<GroupPostDetailScreen> {
  V2Group? _group;
  V2GroupPost? _post;
  List<V2GroupComment> _comments = [];
  bool _loading = true;
  bool _loadingMoreComments = false;
  bool _loadingComments = false;
  Object? _commentsError;
  String _commentSort = 'newest';
  int _commentRequest = 0;
  bool _commentsHasNext = false;
  int _commentsPage = 1;
  Object? _error;
  bool _expired = false;
  bool _postMutationPending = false;
  bool _summaryPending = false;
  final _pendingCommentLikes = <int>{};
  int _loadRevision = 0;
  VoidCallback? _stopSession;
  bool get _active => mounted && !_expired;
  final _commentController = TextEditingController();
  final _commentFocus = FocusNode();
  V2GroupComment? _replyTarget;
  bool _submittingComment = false;
  bool get _canComment => _group?.membership.status == 'active';
  bool get _canSummarizeDiscussion =>
      _active &&
      !_loading &&
      _error == null &&
      widget.commentId == null &&
      _group?.privacy == 'public' &&
      _group?.membership.isMember == true &&
      _group?.membership.status == 'active' &&
      _group?.isActive == 1 &&
      _post?.content.trim().isNotEmpty == true;

  @override
  void initState() {
    super.initState();
    final store = ref.read(tokenStoreProvider);
    _expired = store.isSessionChanging;
    _stopSession = store.listenSessionChanges(_expire);
    ref.listenManual(groupsApiProvider, (previous, next) {
      if (!identical(previous, next)) _expire();
    });
    _load();
  }

  @override
  void dispose() {
    _stopSession?.call();
    _commentController.dispose();
    _commentFocus.dispose();
    super.dispose();
  }

  void _expire() {
    if (!_active) return;
    _commentController.clear();
    setState(() {
      _expired = true;
      _group = null;
      _post = null;
      _comments = [];
      _replyTarget = null;
      _commentRequest++;
    });
  }

  Future<void> _load() async {
    if (!_active) return;
    final revision = ++_loadRevision;
    bool valid() => _active && revision == _loadRevision;
    setState(() {
      _loading = true;
      _error = null;
      _commentsPage = 1;
      _commentsHasNext = false;
      _commentRequest++;
      _comments = [];
      _loadingComments = false;
      _loadingMoreComments = false;
    });
    try {
      final api = ref.read(groupsApiProvider);
      final targetGroup = widget.groupId;
      final group = targetGroup == null
          ? await api.getGroup(widget.slug!)
          : await api.getGroupById(targetGroup);
      if (!valid()) return;
      if (group.groupId <= 0 ||
          (targetGroup != null && group.groupId != targetGroup) ||
          (widget.slug != null && group.slug != widget.slug)) {
        throw const FormatException('Unexpected group');
      }
      final post = await api.getPost(
        groupId: group.groupId,
        postId: widget.postId,
      );
      if (!valid()) return;
      if (post.groupId != group.groupId || post.postId != widget.postId) {
        throw const FormatException('Unexpected group post');
      }
      setState(() {
        _group = group;
        _post = post;
        _loading = false;
      });
      await _readComments();
    } catch (e) {
      if (!valid()) return;
      setState(() {
        _error = e;
        _loading = false;
        _loadingMoreComments = false;
      });
    }
  }

  Future<void> _readComments({bool append = false}) async {
    final post = _post;
    final target = widget.commentId;
    if (!_active ||
        post == null ||
        _loading ||
        (append &&
            (target != null ||
                _loadingComments ||
                _loadingMoreComments ||
                !_commentsHasNext))) {
      return;
    }
    final revision = _loadRevision;
    final request = ++_commentRequest;
    bool current() =>
        _active &&
        revision == _loadRevision &&
        request == _commentRequest &&
        _post?.postId == post.postId;
    final next = append ? _commentsPage + 1 : 1;
    setState(() {
      _commentsError = null;
      _loadingComments = !append;
      _loadingMoreComments = append;
      if (!append) {
        _comments = [];
        _commentsHasNext = false;
      }
    });
    try {
      final page = await ref
          .read(groupsApiProvider)
          .comments(
            groupId: post.groupId,
            postId: post.postId,
            page: next,
            size: target == null ? 20 : 1,
            commentId: target,
            sort: _commentSort,
          );
      if (!current()) return;
      setState(() {
        _comments = {
          for (final comment in [..._comments, ...page.items])
            if (comment.postId == post.postId &&
                comment.commentId > 0 &&
                (target == null || comment.commentId == target))
              comment.commentId: comment,
        }.values.toList();
        _commentsPage = next;
        _commentsHasNext = target == null && page.hasNext;
        _loadingComments = false;
        _loadingMoreComments = false;
      });
    } catch (e) {
      if (!current()) return;
      setState(() {
        if (!append) _commentsError = e;
        _loadingComments = false;
        _loadingMoreComments = false;
      });
      if (append) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
      }
    }
  }

  String _formatDate(String iso) {
    final dt = DateTime.tryParse(iso);
    if (dt == null) return iso;
    return DateFormat.yMMMd().add_Hm().format(dt.toLocal());
  }

  Future<void> _togglePin() => _mutatePost((post) async {
    final pinned = await ref
        .read(groupsApiProvider)
        .setGroupPostPinStatus(
          groupId: post.groupId,
          postId: post.postId,
          isPinned: !post.isPinned,
        );
    return (V2GroupPost current) => current.copyWith(isPinned: pinned);
  });

  Future<void> _toggleLike() => _mutatePost((post) async {
    final state = await ref
        .read(groupsApiProvider)
        .setGroupPostLikeStatus(
          groupId: post.groupId,
          postId: post.postId,
          liked: !post.isLikedByMe,
        );
    return (V2GroupPost current) =>
        current.copyWith(isLikedByMe: state.liked, likesCount: state.count);
  });

  Future<void> _toggleBookmark() => _mutatePost((post) async {
    final marked = await ref
        .read(groupsApiProvider)
        .setGroupPostBookmarkStatus(
          groupId: post.groupId,
          postId: post.postId,
          bookmarked: !post.isBookmarkedByMe,
        );
    return (V2GroupPost current) => current.copyWith(isBookmarkedByMe: marked);
  });

  Future<void> _mutatePost(
    Future<V2GroupPost Function(V2GroupPost)> Function(V2GroupPost) mutate,
  ) async {
    final post = _post;
    if (!_active ||
        post == null ||
        _postMutationPending ||
        !requireAuthenticatedAction(context, ref)) {
      return;
    }
    final revision = _loadRevision;
    bool valid() => _active && revision == _loadRevision && _post != null;
    setState(() => _postMutationPending = true);
    try {
      final update = await mutate(post);
      if (valid()) setState(() => _post = update(_post!));
    } catch (error) {
      if (!valid()) return;
      if (error is ApiException && error.isNotFound) {
        setState(() {
          _post = null;
          _comments = [];
          _error = error;
        });
      }
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(ErrorView.describe(context, error))),
      );
    } finally {
      if (_active) setState(() => _postMutationPending = false);
    }
  }

  Future<void> _submitComment() async {
    final post = _post;
    final target = _replyTarget;
    if (!_active ||
        !_canComment ||
        post == null ||
        _loading ||
        _submittingComment) {
      return;
    }
    if (target != null && target.postId != post.postId) return;
    if (!requireAuthenticatedAction(context, ref)) return;
    final text = _commentController.text.trim();
    if (text.isEmpty || utf8.encode(text).length > 1000) return;
    final revision = _loadRevision;
    bool current() =>
        _active && revision == _loadRevision && _post?.postId == post.postId;
    setState(() => _submittingComment = true);
    try {
      final created = await ref
          .read(groupsApiProvider)
          .createComment(
            groupId: post.groupId,
            postId: post.postId,
            content: text,
            parentCommentId: target?.commentId,
          );
      if (!current()) return;
      if (created.postId != post.postId ||
          created.commentId < 1 ||
          created.commentId > 9007199254740991 ||
          created.parentCommentId != target?.commentId) {
        throw const FormatException('Unexpected group comment receipt');
      }
      setState(() {
        _commentController.clear();
        _replyTarget = null;
        final updated = _post!;
        _post = updated.copyWith(commentsCount: updated.commentsCount + 1);
      });
      if (target != null) {
        final l10n = AppLocalizations.of(context);
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(l10n.t('post.comment.reply_sent'))),
        );
      }
      if (widget.commentId == null) await _readComments();
    } catch (e) {
      if (!current()) return;
      final l10n = AppLocalizations.of(context);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            e is FormatException
                ? l10n.t('group.comment_unconfirmed')
                : ErrorView.describe(context, e),
          ),
        ),
      );
    } finally {
      if (_active) setState(() => _submittingComment = false);
    }
  }

  void _replyTo(V2GroupComment comment) {
    if (!_active ||
        !_canComment ||
        _submittingComment ||
        comment.postId != _post?.postId) {
      return;
    }
    setState(() => _replyTarget = comment);
    _commentFocus.requestFocus();
  }

  Future<void> _deleteComment(V2GroupComment comment) async {
    if (_group == null || _post == null) return;
    if (!requireAuthenticatedAction(context, ref)) return;
    final revision = _loadRevision;
    try {
      await ref
          .read(groupsApiProvider)
          .deleteComment(
            groupId: _group!.groupId,
            postId: _post!.postId,
            commentId: comment.commentId,
          );
      if (!_active || revision != _loadRevision) return;
      setState(() {
        _comments = _comments
            .where((item) => item.commentId != comment.commentId)
            .toList();
        final post = _post;
        if (post != null) {
          _post = post.copyWith(
            commentsCount: (post.commentsCount - 1).clamp(0, 1 << 30),
          );
        }
      });
      await _readComments();
    } catch (e) {
      if (!_active) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _toggleCommentLike(V2GroupComment comment) async {
    final post = _post;
    final id = comment.commentId;
    if (!_active ||
        post == null ||
        _pendingCommentLikes.contains(id) ||
        !requireAuthenticatedAction(context, ref)) {
      return;
    }
    final revision = _loadRevision;
    bool valid() => _active && revision == _loadRevision && _post != null;
    _pendingCommentLikes.add(id);
    try {
      final state = await ref
          .read(groupsApiProvider)
          .setCommentLikeStatus(
            groupId: post.groupId,
            postId: post.postId,
            commentId: id,
            liked: !comment.isLikedByMe,
          );
      if (!valid()) return;
      if (_commentSort == 'popular' && widget.commentId == null) {
        await _readComments();
        return;
      }
      setState(() {
        _comments = [
          for (final current in _comments)
            if (current.commentId == id)
              current.copyWith(
                isLikedByMe: state.liked,
                likesCount: state.count,
              )
            else
              current,
        ];
      });
    } catch (error) {
      if (!valid()) return;
      if (error is ApiException && error.isNotFound) {
        setState(
          () => _comments = _comments
              .where((current) => current.commentId != id)
              .toList(),
        );
      }
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(ErrorView.describe(context, error))),
      );
    } finally {
      _pendingCommentLikes.remove(id);
    }
  }

  Future<void> _sharePost() async {
    final post = _post;
    if (!_active || _loading || _error != null || post == null) return;
    final revision = _loadRevision;
    bool current() => _active && revision == _loadRevision;
    final l10n = AppLocalizations.of(context);
    final url = groupPostShareUrl(
      (groupId: post.groupId, postId: post.postId, commentId: widget.commentId),
      configuredBase: ref.read(appConfigBundleProvider).groupPostShareBaseUrl,
      browserEntry: kIsWeb ? Uri.base : null,
    );
    if (url == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('group.share_unavailable'))),
      );
      return;
    }
    try {
      await Clipboard.setData(ClipboardData(text: url.toString()));
      if (current()) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(l10n.t('group.share_copied'))));
      }
    } catch (_) {
      if (!current()) return;
      await showDialog<void>(
        context: context,
        builder: (dialogContext) => AlertDialog(
          title: Text(l10n.t('group.share_post')),
          content: SelectableText(url.toString()),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(dialogContext).pop(),
              child: Text(l10n.t('common.cancel')),
            ),
          ],
        ),
      );
    }
  }
}
