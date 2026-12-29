part of 'profile_screen.dart';

abstract class _ProfileController extends ConsumerState<ProfileScreen>
    with SingleTickerProviderStateMixin {
  V2PublicUser? _user;
  List<V2Post> _posts = [];
  bool _loading = true;
  bool _loadingPosts = false;
  bool _loadingMore = false;
  bool _hasNext = false;
  int _page = 1;
  Object? _error;
  Object? _postsError;
  int _scope = 0;
  bool _relationshipBusy = false;
  bool _locallyBlocked = false;
  List<V2PublicUser> _mutualFollowing = const [];
  int _mutualFollowingTotal = 0;
  late final _tabs = TabController(length: 3, vsync: this);
  final _headerScroll = ScrollController();

  void _updateTitle() {
    final collapsed = _headerScroll.offset > 130;
    if (collapsed != _showAppBarTitle) {
      setState(() => _showAppBarTitle = collapsed);
    }
  }

  bool _showAppBarTitle = false;
  late AuthRepository _auth;
  late int _revision;
  late bool _changing;
  VoidCallback? _stopObserving;

  @override
  void initState() {
    super.initState();
    _headerScroll.addListener(_updateTitle);
    _observe(ref.read(authRepositoryProvider));
    _load();
  }

  void _observe(AuthRepository auth) {
    _stopObserving?.call();
    _auth = auth;
    _revision = auth.sessionRevision;
    _changing = auth.isSessionChanging;
    _stopObserving = auth.listenSessionChanges(() {
      if (!mounted || !identical(auth, _auth)) return;
      if (_revision == auth.sessionRevision &&
          _changing == auth.isSessionChanging) {
        return;
      }
      _revision = auth.sessionRevision;
      _changing = auth.isSessionChanging;
      _resetProfile();
    });
  }

  void _resetProfile() {
    setState(() {
      _scope++;
      _relationshipBusy = false;
      _locallyBlocked = false;
      _user = null;
      _posts = [];
      _mutualFollowing = const [];
      _mutualFollowingTotal = 0;
      _error = null;
      _postsError = null;
      _loadingPosts = false;
      _loading = true;
    });
    if (!_changing) _load();
  }

  bool _isCurrent(int scope) =>
      mounted &&
      scope == _scope &&
      identical(ref.read(authRepositoryProvider), _auth) &&
      _auth.sessionRevision == _revision &&
      !_auth.isSessionChanging;

  bool get _restricted =>
      _locallyBlocked ||
      (_user?.relationship.isBlocking ?? false) ||
      (_user?.relationship.isBlocked ?? false);

  @override
  void didUpdateWidget(covariant ProfileScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.userId != widget.userId) _resetProfile();
  }

  @override
  void dispose() {
    _stopObserving?.call();
    _tabs.dispose();
    _headerScroll.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final scope = _scope;
    final target = widget.userId;
    if (!_isCurrent(scope)) return;
    setState(() {
      _loading = true;
      _error = null;
      _page = 1;
      _hasNext = false;
      _loadingMore = false;
    });
    try {
      final user = await ref.read(usersRepositoryProvider).getUserById(target);
      if (!_isCurrent(scope)) return;
      setState(() {
        _user = user;
        _loading = false;
      });
      await Future.wait([_loadPosts(), _loadMutualFollowing(user, scope)]);
    } catch (e) {
      if (!_isCurrent(scope)) return;
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  Future<void> _loadMutualFollowing(V2PublicUser user, int scope) async {
    if (user.relationship.isSelf ||
        user.relationship.isBlocked ||
        user.relationship.isBlocking ||
        !ref.read(authSessionProvider).isAuthenticated) {
      return;
    }
    try {
      final res = await ref
          .read(usersApiProvider)
          .getMutualFollowing(user.userId, page: 1, size: 3);
      if (!_isCurrent(scope)) return;
      setState(() {
        _mutualFollowing = res.items;
        _mutualFollowingTotal = res.total > 0 ? res.total : res.items.length;
      });
    } catch (_) {
      // Mutual-following strip is optional social context.
    }
  }

  Future<void> _loadPosts() async {
    final scope = _scope;
    final target = widget.userId;
    if (!_isCurrent(scope) || _loadingPosts || _user?.userId != target) return;
    setState(() {
      _loadingPosts = true;
      _postsError = null;
    });
    try {
      final posts = await ref
          .read(postsApiProvider)
          .getUserPostsById(target, page: 1, size: 20);
      if (!_isCurrent(scope)) return;
      setState(() {
        _posts = posts.items;
        _page = 1;
        _hasNext = posts.hasNext;
      });
    } catch (e) {
      if (!_isCurrent(scope)) return;
      setState(() => _postsError = e);
    } finally {
      if (_isCurrent(scope)) setState(() => _loadingPosts = false);
    }
  }

  Future<void> _loadMore() async {
    if (_loadingMore || !_hasNext || _loading || _loadingPosts) return;
    final scope = _scope;
    if (!_isCurrent(scope)) return;
    setState(() => _loadingMore = true);
    try {
      final next = _page + 1;
      final page = await ref
          .read(postsApiProvider)
          .getUserPostsById(widget.userId, page: next, size: 20);
      if (!_isCurrent(scope)) return;
      setState(() {
        _posts = appendProfilePosts(_posts, page.items);
        _page = next;
        _hasNext = page.hasNext;
        _loadingMore = false;
      });
    } catch (e) {
      if (!_isCurrent(scope)) return;
      setState(() => _loadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _toggleFollow() async {
    final user = _user;
    final scope = _scope;
    if (user == null ||
        user.userId != widget.userId ||
        _restricted ||
        _relationshipBusy ||
        !_isCurrent(scope)) {
      return;
    }
    if (!requireAuthenticatedAction(context, ref)) return;
    final wasFollowing = user.relationship.isFollowing;
    setState(() => _relationshipBusy = true);
    try {
      final repo = ref.read(usersRepositoryProvider);
      final rel = wasFollowing
          ? await repo.unfollow(user.userId)
          : await repo.follow(user.userId);
      if (!_isCurrent(scope)) return;
      setState(() {
        _user = V2PublicUser(
          userId: _user!.userId,
          username: _user!.username,
          displayName: _user!.displayName,
          avatarUrl: _user!.avatarUrl,
          bio: _user!.bio,
          location: _user!.location,
          website: _user!.website,
          isVerified: _user!.isVerified,
          followersCount:
              _user!.followersCount +
              (rel.isFollowing && !wasFollowing
                  ? 1
                  : !rel.isFollowing && wasFollowing
                  ? -1
                  : 0),
          followingCount: _user!.followingCount,
          postsCount: _user!.postsCount,
          likesCount: _user!.likesCount,
          relationship: rel,
          onlineStatus: _user!.onlineStatus,
          lastSeenAt: _user!.lastSeenAt,
        );
      });
    } catch (e) {
      if (!_isCurrent(scope)) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (_isCurrent(scope)) setState(() => _relationshipBusy = false);
    }
  }

  Future<void> _changeVisibility(_VisibilityAction action) async {
    final user = _user;
    final scope = _scope;
    if (user == null ||
        user.userId != widget.userId ||
        user.relationship.isSelf ||
        _relationshipBusy ||
        !_isCurrent(scope)) {
      return;
    }
    if (!requireAuthenticatedAction(context, ref)) return;
    final repository = ref.read(usersRepositoryProvider);
    final l10n = AppLocalizations.of(context);
    setState(() => _relationshipBusy = true);
    try {
      if (action == _VisibilityAction.block) {
        final name = user.displayName.isEmpty
            ? user.username
            : user.displayName;
        final confirmed = await showDialog<bool>(
          context: context,
          builder: (dialog) => AlertDialog(
            title: Text(l10n.t('visibility.block')),
            content: Text(
              l10n.t('visibility.confirmBlock').replaceFirst('{name}', name),
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(dialog, false),
                child: Text(l10n.t('common.cancel')),
              ),
              FilledButton(
                onPressed: () => Navigator.pop(dialog, true),
                child: Text(l10n.t('visibility.block')),
              ),
            ],
          ),
        );
        if (confirmed != true ||
            !_isCurrent(scope) ||
            !identical(ref.read(usersRepositoryProvider), repository)) {
          return;
        }
        await repository.blockUser(user.userId);
        if (!_isCurrent(scope)) return;
        setState(() => _locallyBlocked = true);
        ref.invalidate(profilePinnedPostProvider(user.userId));
        await _load();
      } else {
        final expiry = action == _VisibilityAction.muteDay
            ? DateTime.now().toUtc().add(const Duration(hours: 24))
            : null;
        await repository.muteUser(user.userId, expiresAt: expiry);
      }
      if (_isCurrent(scope)) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(l10n.t('visibility.saved'))));
      }
    } catch (error) {
      if (_isCurrent(scope)) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(ErrorView.describe(context, error))),
        );
      }
    } finally {
      if (_isCurrent(scope)) setState(() => _relationshipBusy = false);
    }
  }

  Future<void> _openDirectMessage() async {
    final user = _user;
    final scope = _scope;
    if (user == null ||
        user.userId != widget.userId ||
        _restricted ||
        _relationshipBusy ||
        !_isCurrent(scope)) {
      return;
    }
    if (!requireAuthenticatedAction(context, ref)) return;
    try {
      final conversation = await ref
          .read(chatApiProvider)
          .openConversation(userId: user.userId);
      if (!_isCurrent(scope) || _restricted) return;
      final displayName = user.displayName.trim().isNotEmpty
          ? user.displayName
          : user.username;
      context.push(
        '/chat/conversation/${conversation.conversationId}',
        extra: {'title': displayName, 'name': displayName},
      );
    } catch (e) {
      if (!_isCurrent(scope)) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }
}
