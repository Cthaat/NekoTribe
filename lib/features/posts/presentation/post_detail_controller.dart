part of 'post_detail_screen.dart';

abstract class _PostDetailController extends ConsumerState<PostDetailScreen> {
  V2Post? _post;
  bool _showRetweets = false;
  bool _relatedSelected = false;
  List<V2Comment> _comments = [];
  List<V2Post> _relatedPosts = [];
  int _relatedPage = 0;
  int _relatedRevision = 0;
  bool _relatedPending = false;
  bool _relatedHasNext = false;
  Object? _relatedError;
  bool _loading = true;
  bool _loadingMore = false;
  bool _commentsPending = false;
  Object? _commentsError;
  bool _hasNext = false;
  int _page = 1;
  int _loadRevision = 0;
  bool _expired = false;
  Object? _error;
  VoidCallback? _stopSession;
  final _pendingCommentLikes = <int>{};
  bool _deletingComment = false;
  V2Comment? _replyTarget;
  bool _sendingComment = false;
  double _composerHeight = 108;
  final _replyController = TextEditingController();
  final _readProgress = ValueNotifier<double>(0);
  bool get _active => mounted && !_expired;
  bool get _b21Enabled =>
      widget.b21EnabledOverride ?? b21BookmarksRevisionsEnabled;

  @override
  void initState() {
    super.initState();
    final store = ref.read(tokenStoreProvider);
    _expired = store.isSessionChanging;
    _stopSession = store.listenSessionChanges(_expire);
    ref.listenManual(postsApiProvider, (previous, next) {
      if (!identical(previous, next)) _expire();
    });
    ref.listenManual(
      authSessionProvider.select((session) => session.isAuthenticated),
      (_, signedIn) {
        if (!_active) return;
        if (signedIn) {
          _loadRelatedPosts(reset: true);
        } else {
          _relatedRevision++;
          setState(() {
            _relatedPosts = [];
            _relatedPage = 0;
            _relatedError = null;
            _relatedPending = false;
            _relatedHasNext = false;
          });
        }
      },
    );
    _load();
  }

  @override
  void dispose() {
    _stopSession?.call();
    _replyController.dispose();
    _readProgress.dispose();
    super.dispose();
  }

  void _expire() {
    if (!_active) return;
    _replyController.clear();
    setState(() {
      _expired = true;
      _post = null;
      _comments = [];
      _relatedPosts = [];
      _replyTarget = null;
      _error = null;
    });
  }

  void _leaveDeletedPost() {
    if (!_active) return;
    if (context.canPop()) {
      context.pop(widget.postId);
    } else {
      context.go('/feed');
    }
  }

  Future<void> _load() async {
    if (!_active) return;
    final revision = ++_loadRevision;
    bool valid() => _active && revision == _loadRevision;
    setState(() {
      _loading = true;
      _error = null;
      _comments = [];
      _commentsPending = false;
      _commentsError = null;
      _page = 1;
      _hasNext = false;
      _loadingMore = false;
    });
    try {
      final post = await ref.read(postsApiProvider).getPost(widget.postId);
      if (!valid()) return;
      setState(() {
        _post = post;
        _loading = false;
      });
      _loadRelatedPosts(reset: true);
      await _loadComments();
    } catch (e) {
      if (!valid()) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  Future<void> _loadComments() async {
    if (!_active || _commentsPending || _post == null) return;
    final revision = _loadRevision;
    bool valid() => _active && revision == _loadRevision;
    setState(() {
      _commentsPending = true;
      _commentsError = null;
    });
    try {
      final api = ref.read(postsApiProvider);
      final commentId = widget.commentId;
      final page = commentId == null
          ? await api.getComments(widget.postId, page: 1, size: 20)
          : null;
      final comment = commentId == null
          ? null
          : await api.getComment(widget.postId, commentId);
      if (!valid()) return;
      setState(() {
        _comments = page?.items ?? [if (comment != null) comment];
        _page = 1;
        _hasNext = page?.hasNext ?? false;
        _commentsPending = false;
      });
    } catch (e) {
      if (!valid()) return;
      setState(() {
        _commentsError = e;
        _commentsPending = false;
      });
    }
  }

  Future<void> _loadMore() async {
    if (!_active || _loadingMore || !_hasNext || _loading) return;
    final revision = _loadRevision;
    bool valid() => _active && revision == _loadRevision;
    setState(() => _loadingMore = true);
    try {
      final next = _page + 1;
      final page = await ref
          .read(postsApiProvider)
          .getComments(widget.postId, page: next, size: 20);
      if (!valid()) return;
      setState(() {
        _comments = [..._comments, ...page.items];
        _page = next;
        _hasNext = page.hasNext;
        _loadingMore = false;
      });
    } catch (e) {
      if (!valid()) return;
      setState(() => _loadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _loadRelatedPosts({bool reset = false}) async {
    if (!_active ||
        widget.commentId != null ||
        _post == null ||
        !ref.read(authSessionProvider).isAuthenticated ||
        (!reset && (_relatedPending || !_relatedHasNext))) {
      return;
    }
    final revision = ++_relatedRevision;
    final retweets = _showRetweets;
    bool valid() => _active && revision == _relatedRevision;
    final page = reset ? 1 : _relatedPage + 1;
    setState(() {
      _relatedPending = true;
      _relatedError = null;
      if (reset) {
        _relatedPosts = [];
        _relatedPage = 0;
        _relatedHasNext = false;
      }
    });
    try {
      final api = ref.read(postsApiProvider);
      final result = await (retweets
          ? api.getRetweets(widget.postId, page: page, size: 10)
          : api.getReplies(
              widget.postId,
              page: page,
              size: 10,
              sort: 'oldest',
            ));
      if (!valid()) return;
      final seen = <int>{
        if (!reset) ..._relatedPosts.map((post) => post.postId),
      };
      setState(() {
        _relatedPosts = [
          if (!reset) ..._relatedPosts,
          for (final post in result.items)
            if ((retweets ? post.repostOfPostId : post.replyToPostId) ==
                    widget.postId &&
                seen.add(post.postId))
              post,
        ];
        _relatedPage = page;
        _relatedHasNext = result.hasNext;
      });
    } catch (error) {
      if (valid()) setState(() => _relatedError = error);
    } finally {
      if (valid()) setState(() => _relatedPending = false);
    }
  }

  void _selectRelatedPosts({required bool retweets}) {
    if (!_active || (_relatedSelected && _showRetweets == retweets)) return;
    setState(() {
      _relatedSelected = true;
      _showRetweets = retweets;
    });
    _loadRelatedPosts(reset: true);
  }

  Future<void> _submitReply() async {
    if (!_active ||
        _sendingComment ||
        !requireAuthenticatedAction(context, ref)) {
      return;
    }
    final text = _replyController.text.trim();
    if (text.isEmpty) return;
    final parent = _replyTarget;
    final revision = _loadRevision;
    bool valid() => _active && revision == _loadRevision;
    setState(() => _sendingComment = true);
    try {
      final comment = await ref
          .read(postsApiProvider)
          .createComment(
            postId: widget.postId,
            content: text,
            parentCommentId: parent?.commentId,
          );
      if (!valid()) return;
      setState(() {
        if (widget.commentId == null) _comments.insert(0, comment);
        _replyTarget = null;
        _replyController.clear();
      });
      if (widget.commentId != null) {
        final l10n = AppLocalizations.of(context);
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(l10n.t('post.comment.reply_sent'))),
        );
      }
    } catch (e) {
      if (!valid()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (_active) setState(() => _sendingComment = false);
    }
  }

  void _replyToComment(V2Comment comment) {
    if (!_active ||
        _sendingComment ||
        !requireAuthenticatedAction(context, ref)) {
      return;
    }
    setState(() => _replyTarget = comment);
  }

  Future<void> _deleteComment(V2Comment comment) async {
    if (!_active ||
        _deletingComment ||
        !comment.canDelete ||
        !requireAuthenticatedAction(context, ref)) {
      return;
    }
    final revision = _loadRevision;
    bool valid() => _active && revision == _loadRevision;
    final l10n = AppLocalizations.of(context);
    setState(() => _deletingComment = true);
    try {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (dialogContext) => AlertDialog(
          title: Text(l10n.t('post.comment.delete_title')),
          content: Text(l10n.t('post.comment.delete_body')),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialogContext, false),
              child: Text(l10n.t('common.cancel')),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(dialogContext, true),
              child: Text(l10n.t('common.delete')),
            ),
          ],
        ),
      );
      if (confirmed != true || !valid()) return;
      await ref.read(postsApiProvider).deleteComment(comment.commentId);
      if (valid()) _removeComment(comment.commentId);
    } catch (error) {
      if (!valid()) return;
      if (error is ApiException && error.isNotFound) {
        _removeComment(comment.commentId);
      }
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(ErrorView.describe(context, error))),
      );
    } finally {
      if (_active) setState(() => _deletingComment = false);
    }
  }

  void _removeComment(int id) {
    setState(() {
      _comments = _comments
          .where((comment) => comment.commentId != id)
          .toList();
    });
  }

  Future<void> _toggleCommentLike(V2Comment comment) async {
    final id = comment.commentId;
    if (!_active ||
        _pendingCommentLikes.contains(id) ||
        !requireAuthenticatedAction(context, ref)) {
      return;
    }
    final revision = _loadRevision;
    bool valid() => _active && revision == _loadRevision;
    setState(() => _pendingCommentLikes.add(id));
    try {
      final api = ref.read(postsApiProvider);
      final state = await (comment.isLiked
          ? api.unlikeComment(id)
          : api.likeComment(id));
      if (!valid()) return;
      setState(() {
        _comments = [
          for (final item in _comments)
            if (item.commentId == id) item.withLikeState(state) else item,
        ];
      });
    } catch (e) {
      if (!valid()) return;
      if (e is ApiException && e.isNotFound) {
        _removeComment(id);
      }
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (_active) setState(() => _pendingCommentLikes.remove(id));
    }
  }

  Future<void> _openCompose() async {
    if (!_active || !requireAuthenticatedAction(context, ref)) return;
    final created = await Navigator.of(context).push<V2Post>(
      MaterialPageRoute(
        builder: (_) => ComposePostScreen(replyToPostId: widget.postId),
      ),
    );
    if (created != null && _active) _loadRelatedPosts(reset: true);
  }
}
