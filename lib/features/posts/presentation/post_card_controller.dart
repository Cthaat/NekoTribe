part of 'post_card.dart';

abstract class _PostCardController extends ConsumerState<PostCard> {
  late V2Post _post;
  bool _busyLike = false;
  bool _busyBookmark = false;
  bool _busyRetweet = false;
  bool _busyDelete = false;
  bool _expandedText = false;

  @override
  void initState() {
    super.initState();
    _post = widget.post;
  }

  @override
  void didUpdateWidget(PostCard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.post.postId != widget.post.postId) {
      _post = widget.post;
      return;
    }
    // Keep parent refreshes available while likes and bookmarks await a receipt.
    if (!_busyRetweet) {
      _post = widget.post;
    }
  }

  bool Function() _captureInteraction(PostsApi api, int postId) {
    final session = ref.read(tokenStoreProvider);
    final revision = session.revision;
    return () =>
        mounted &&
        _post.postId == postId &&
        session.revision == revision &&
        !session.isSessionChanging &&
        identical(ref.read(postsApiProvider), api);
  }

  Future<void> _toggleLike() async {
    if (_busyLike) return;
    if (!requireAuthenticatedAction(context, ref)) return;
    setState(() => _busyLike = true);
    final api = ref.read(postsApiProvider);
    final postId = _post.postId;
    final current = _captureInteraction(api, postId);
    final wasLiked = _post.viewerState.isLiked;
    try {
      final newState = wasLiked
          ? await api.unlikePost(postId)
          : await api.likePost(postId);
      if (!current()) return;
      setState(() {
        _post = _post.copyWith(
          viewerState: _post.viewerState.copyWith(isLiked: newState.isLiked),
          stats: _post.stats.copyWith(likesCount: newState.likesCount),
        );
      });
      widget.onChanged?.call(_post);
    } catch (error) {
      if (current()) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(ErrorView.describe(context, error))),
        );
      }
    } finally {
      if (mounted) setState(() => _busyLike = false);
    }
  }

  Future<void> _toggleBookmark() async {
    if (_busyBookmark) return;
    if (!requireAuthenticatedAction(context, ref)) return;
    setState(() => _busyBookmark = true);
    final api = ref.read(postsApiProvider);
    final postId = _post.postId;
    final current = _captureInteraction(api, postId);
    final wasBookmarked = _post.viewerState.isBookmarked;
    try {
      final newState = wasBookmarked
          ? await api.unbookmarkPost(postId)
          : await api.bookmarkPost(postId);
      if (!current()) return;
      setState(
        () => _post = _post.copyWith(
          viewerState: _post.viewerState.copyWith(
            isBookmarked: newState.isBookmarked,
          ),
        ),
      );
      widget.onChanged?.call(_post);
      widget.onBookmarkChanged?.call(newState.isBookmarked);
    } catch (error) {
      if (current()) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(ErrorView.describe(context, error))),
        );
      }
    } finally {
      if (mounted) setState(() => _busyBookmark = false);
    }
  }

  Future<void> _deletePost() async {
    if (_busyDelete || !_post.viewerState.canDelete) return;
    if (!requireAuthenticatedAction(context, ref)) return;
    final l10n = AppLocalizations.of(context);
    final api = ref.read(postsApiProvider);
    final tokens = ref.read(tokenStoreProvider);
    final revision = tokens.revision;
    final postId = _post.postId;
    bool current() =>
        mounted &&
        tokens.revision == revision &&
        !tokens.isSessionChanging &&
        identical(ref.read(postsApiProvider), api) &&
        _post.postId == postId;
    _busyDelete = true;
    try {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (dialogContext) => AlertDialog(
          title: Text(l10n.t('post.delete.title')),
          content: Text(l10n.t('post.delete.body')),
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
      if (confirmed != true || !current() || !_post.viewerState.canDelete) {
        return;
      }
      await api.deletePost(postId);
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('post.deleted'))));
      widget.onDeleted?.call();
    } catch (e) {
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      _busyDelete = false;
    }
  }

  Future<void> _quotePost() async {
    if (_busyRetweet) return;
    if (!requireAuthenticatedAction(context, ref)) return;
    final l10n = AppLocalizations.of(context);
    final api = ref.read(postsApiProvider);
    final session = ref.read(tokenStoreProvider);
    final revision = session.revision;
    final postId = _post.postId;
    bool valid() =>
        mounted &&
        _post.postId == postId &&
        session.revision == revision &&
        !session.isSessionChanging &&
        identical(api, ref.read(postsApiProvider));
    setState(() => _busyRetweet = true);
    try {
      final text = await showDialog<String>(
        context: context,
        builder: (_) => _QuotePostDialog(l10n: l10n),
      );
      if (text == null || !valid()) return;
      await api.createRetweet(postId: postId, content: text);
      if (!valid()) return;
      setState(() {
        _post = _post.copyWith(
          stats: _post.stats.copyWith(
            retweetsCount: _post.stats.retweetsCount + 1,
          ),
        );
      });
      widget.onChanged?.call(_post);
      widget.onRetweeted?.call();
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('post.quote.posted'))));
    } catch (e) {
      if (!valid()) return;
      final message = e is UnconfirmedRetweetError
          ? l10n.t('post.quote.unconfirmed')
          : ErrorView.describe(context, e);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(message)));
    } finally {
      if (mounted) setState(() => _busyRetweet = false);
    }
  }

  Future<void> _sendFeedback(String feedback) async {
    if (!requireAuthenticatedAction(context, ref)) return;
    final l10n = AppLocalizations.of(context);
    final api = ref.read(postsApiProvider);
    final id = _post.postId;
    final current = _captureInteraction(api, id);
    try {
      await api.recordRecommendationFeedback(postId: id, feedback: feedback);
      if (!current()) return;
      widget.onRecommendationFeedback?.call();
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('post.feedback.saved'))));
    } catch (e) {
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _openPost() async {
    final id = _post.postId;
    final current = _captureInteraction(ref.read(postsApiProvider), id);
    V2Post? saved;
    final receipt = ref.listenManual(savedPostProvider(id), (_, updated) {
      if (current() && updated?.postId == id) saved = updated;
    });
    try {
      final deletedId = await context.push<int>('/posts/$id');
      if (!current()) return;
      if (deletedId == id) {
        widget.onDeleted?.call();
      } else if (saved case final updated?) {
        _applyEdit(updated);
      }
    } finally {
      receipt.close();
    }
  }

  Future<void> _editPost() async {
    if (!requireAuthenticatedAction(context, ref)) return;
    final tokens = ref.read(tokenStoreProvider);
    if (tokens.isSessionChanging) return;
    final revision = tokens.revision;
    final api = ref.read(postsApiProvider);
    final id = _post.postId;
    final updated = await context.push<V2Post>('/posts/$id/edit');
    if (!mounted ||
        tokens.revision != revision ||
        tokens.isSessionChanging ||
        !identical(api, ref.read(postsApiProvider)) ||
        _post.postId != id ||
        updated == null ||
        updated.postId != id) {
      return;
    }
    _applyEdit(updated);
  }

  void _applyEdit(V2Post updated) {
    setState(() => _post = updated);
    (widget.onEdited ?? widget.onChanged)?.call(updated);
  }

  void _handleMenu(String value) {
    switch (value) {
      case 'edit':
        _editPost();
        break;
      case 'delete':
        _deletePost();
        break;
      case 'quote':
        _quotePost();
        break;
      case 'profile_pin':
      case 'profile_unpin':
        widget.onChangeProfilePin?.call(value == 'profile_pin');
        break;
      case 'not_interested':
      case 'show_less':
        _sendFeedback(value);
        break;
      case 'knowledge':
        if (requireAuthenticatedAction(context, ref)) {
          openAiConversation(context, knowledge: true);
        }
        break;
      case 'report':
        if (requireAuthenticatedAction(context, ref)) {
          widget.onReport?.call();
        }
        break;
    }
  }
}
