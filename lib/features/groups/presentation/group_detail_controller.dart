part of 'group_detail_screen.dart';

abstract class _GroupDetailController extends ConsumerState<GroupDetailScreen> {
  V2Group? _group;
  List<V2GroupPost> _posts = [];
  bool _loading = true;
  bool _loadingMore = false;
  bool _hasNext = false;
  int _page = 1;
  Object? _error;
  bool _busy = false;
  bool _composing = false;
  DialogRoute<bool>? _composerRoute;
  bool _expired = false;
  int _request = 0;
  late final VoidCallback _stopSessionListener;

  static const _pageSize = 20;

  Future<void> _composePost({ScopedPostDraft? cloud, BuildContext? host});

  @override
  void initState() {
    super.initState();
    final tokens = ref.read(tokenStoreProvider);
    _expired = tokens.isSessionChanging;
    _stopSessionListener = tokens.listenSessionChanges(_expire);
    ref.listenManual(groupsApiProvider, (previous, next) {
      if (!identical(previous, next)) _expire();
    });
    final draft = widget.resumeDraft;
    if (draft == null) {
      _load();
    } else {
      WidgetsBinding.instance.addPostFrameCallback((_) async {
        if (!mounted || _expired) return;
        await _composePost(cloud: draft);
        if (mounted && (ModalRoute.isCurrentOf(context) ?? false)) {
          Navigator.of(context).pop();
        }
      });
    }
  }

  @override
  void dispose() {
    _stopSessionListener();
    _dismissComposer();
    super.dispose();
  }

  @override
  void didUpdateWidget(covariant GroupDetailScreen oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.slug != widget.slug) _expire();
  }

  void _expire() {
    if (!mounted || _expired) return;
    _request++;
    _dismissComposer();
    setState(() {
      _expired = true;
      _group = null;
      _posts = [];
    });
  }

  void _dismissComposer() {
    final route = _composerRoute;
    if (route != null) {
      scheduleMicrotask(() {
        if (route.isActive) route.navigator?.removeRoute(route);
      });
    }
  }

  Future<void> _load() async {
    if (!mounted || _expired) return;
    final request = ++_request;
    bool current() => mounted && request == _request;
    setState(() {
      _loading = true;
      _error = null;
      _page = 1;
      _hasNext = false;
      _loadingMore = false;
    });
    try {
      final api = ref.read(groupsApiProvider);
      final group = await api.getGroup(widget.slug);
      if (!current()) return;
      if (group.groupId <= 0 || group.slug != widget.slug) {
        throw const FormatException('Unexpected group');
      }
      final posts = group.privacy == 'public' || _activeMember(group)
          ? await api.posts(group.groupId, page: 1, size: _pageSize)
          : null;
      if (!current()) return;
      setState(() {
        _group = group;
        _posts = posts?.items ?? [];
        _page = 1;
        _hasNext = posts?.hasNext ?? false;
        _loading = false;
      });
    } catch (e) {
      if (!current()) return;
      _group = null;
      _posts = [];
      setState(() {
        _error = e;
        _loading = false;
      });
    }
  }

  Future<void> _loadMorePosts() async {
    if (_expired || _loadingMore || !_hasNext || _loading || _group == null) {
      return;
    }
    final request = _request;
    setState(() => _loadingMore = true);
    try {
      final next = _page + 1;
      final page = await ref
          .read(groupsApiProvider)
          .posts(_group!.groupId, page: next, size: _pageSize);
      if (!mounted || request != _request) return;
      setState(() {
        _posts = [..._posts, ...page.items];
        _page = next;
        _hasNext = page.hasNext;
        _loadingMore = false;
      });
    } catch (e) {
      if (!mounted || request != _request) return;
      setState(() => _loadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _toggleMembership() async {
    final group = _group;
    if (_expired ||
        _loading ||
        group == null ||
        _busy ||
        !_canChangeMembership(group)) {
      return;
    }
    final api = ref.read(groupsApiProvider);
    final permissionChanged = unreadSummaryEnabled
        ? ref.read(unreadSummaryProvider.notifier).capturePermissionChange()
        : null;
    bool current() =>
        mounted && !_expired && identical(ref.read(groupsApiProvider), api);
    setState(() => _busy = true);
    try {
      final status = group.membership.status;
      if (status == 'active' || status == 'muted' || status == 'pending') {
        await api.leaveGroup(group.groupId);
        permissionChanged?.call();
      } else {
        await api.joinGroup(group.groupId);
      }
      if (!current()) return;
      await _load();
    } catch (e) {
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (current()) setState(() => _busy = false);
    }
  }

  Future<void> _openCloudDrafts() async {
    final group = _group;
    if (_expired ||
        group == null ||
        !requireAuthenticatedAction(context, ref) ||
        ref.read(tokenStoreProvider).isSessionChanging) {
      return;
    }
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) => PostDraftsScreen(
          groupId: group.groupId,
          openEditor: (context, draft) =>
              _composePost(cloud: draft, host: context),
        ),
      ),
    );
  }
}
