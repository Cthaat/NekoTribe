part of 'groups_screen.dart';

typedef _GroupFilter = ({String search, String? privacy, String? category});

const _noGroupFilter = (search: '', privacy: null, category: null);

class _GroupsList extends ConsumerStatefulWidget {
  const _GroupsList({
    super.key,
    required this.mode,
    required this.emptyMessageKey,
    this.emptyActionLabelKey,
    this.onEmptyAction,
  });
  final String mode;
  final String emptyMessageKey;
  final String? emptyActionLabelKey;
  final VoidCallback? onEmptyAction;

  @override
  ConsumerState<_GroupsList> createState() => _GroupsListState();
}

class _GroupsListState extends ConsumerState<_GroupsList>
    with AutomaticKeepAliveClientMixin {
  List<V2Group> _items = [];
  bool _loading = true;
  bool _loadingMore = false;
  bool _hasNext = false;
  int _page = 1;
  int _request = 0;
  bool _expired = false;
  _GroupFilter _filter = _noGroupFilter;
  late final VoidCallback _stopSessionListener;
  Object? _error;

  @override
  bool get wantKeepAlive => true;

  @override
  void initState() {
    super.initState();
    final tokens = ref.read(tokenStoreProvider);
    _expired = tokens.isSessionChanging;
    _stopSessionListener = tokens.listenSessionChanges(_expire);
    _load();
  }

  @override
  void dispose() {
    _stopSessionListener();
    super.dispose();
  }

  void _expire() {
    if (!mounted || _expired) return;
    _request++;
    setState(() {
      _expired = true;
      _items = [];
      _filter = _noGroupFilter;
    });
  }

  Future<PagedResult<V2Group>> _fetchPage(int page) async {
    final api = ref.read(groupsApiProvider);
    if (widget.mode == 'popular') {
      return PagedResult(items: await api.popular());
    }
    final (:search, :privacy, :category) = _filter;
    return widget.mode == 'my'
        ? api.myGroups(
            page: page,
            search: search,
            privacy: privacy,
            category: category,
          )
        : api.list(
            mode: widget.mode,
            page: page,
            search: search,
            privacy: privacy,
            category: category,
          );
  }

  Future<void> _editFilters() async {
    if (_expired) return;
    var (:search, :privacy, :category) = _filter;
    final l10n = AppLocalizations.of(context);
    final choice = await showDialog<_GroupFilter>(
      context: context,
      builder: (dialogContext) => StatefulBuilder(
        builder: (context, update) => AlertDialog(
          title: Text(l10n.t('group.filter.title')),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                TextFormField(
                  initialValue: search,
                  onChanged: (value) => search = value,
                  decoration: InputDecoration(
                    labelText: l10n.t('group.filter.search'),
                  ),
                ),
                DropdownButtonFormField<String>(
                  initialValue: privacy ?? '',
                  isExpanded: true,
                  decoration: InputDecoration(
                    labelText: l10n.t('group.privacy'),
                  ),
                  onChanged: (value) =>
                      update(() => privacy = value == '' ? null : value),
                  items: [
                    DropdownMenuItem(
                      value: '',
                      child: Text(l10n.t('group.filter.all')),
                    ),
                    for (final value in ['public', 'private', 'secret'])
                      DropdownMenuItem(
                        value: value,
                        child: Text(l10n.t('group.privacy.$value')),
                      ),
                  ],
                ),
                DropdownButtonFormField<String>(
                  initialValue: category ?? '',
                  isExpanded: true,
                  decoration: InputDecoration(
                    labelText: l10n.t('group.category'),
                  ),
                  onChanged: (value) =>
                      update(() => category = value == '' ? null : value),
                  items: [
                    DropdownMenuItem(
                      value: '',
                      child: Text(l10n.t('group.filter.all')),
                    ),
                    for (final value in [
                      'tech',
                      'game',
                      'music',
                      'art',
                      'life',
                      'study',
                      'work',
                      'other',
                    ])
                      DropdownMenuItem(
                        value: value,
                        child: Text(l10n.t('group.category.$value')),
                      ),
                  ],
                ),
              ],
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(dialogContext, _noGroupFilter),
              child: Text(l10n.t('group.filter.clear')),
            ),
            FilledButton(
              onPressed: () => Navigator.pop(dialogContext, (
                search: search.trim(),
                privacy: privacy,
                category: category,
              )),
              child: Text(l10n.t('group.filter.apply')),
            ),
          ],
        ),
      ),
    );
    if (!mounted || _expired || choice == null || choice == _filter) return;
    _filter = choice;
    await _load();
  }

  Future<void> _load() async {
    if (_expired) return;
    final request = ++_request;
    setState(() {
      _items = [];
      _loadingMore = false;
      _loading = true;
      _error = null;
      _page = 1;
      _hasNext = false;
    });
    try {
      final page = await _fetchPage(1);
      if (!mounted || request != _request) return;
      setState(() {
        _items = page.items;
        _page = 1;
        _hasNext = page.hasNext;
        _loading = false;
        _loadingMore = false;
      });
    } catch (e) {
      if (!mounted || request != _request) return;
      setState(() {
        _error = e;
        _loading = false;
        _loadingMore = false;
      });
    }
  }

  Future<void> _loadMore() async {
    if (_expired || _loadingMore || !_hasNext || _loading) return;
    final request = _request;
    setState(() => _loadingMore = true);
    try {
      final next = _page + 1;
      final page = await _fetchPage(next);
      if (!mounted || request != _request) return;
      setState(() {
        _items = {
          for (final item in [..._items, ...page.items]) item.groupId: item,
        }.values.toList();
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

  @override
  Widget build(BuildContext context) {
    super.build(context);
    ref.listen(groupsApiProvider, (previous, next) {
      if (!identical(previous, next)) _expire();
    });
    final l10n = AppLocalizations.of(context);
    if (_expired) {
      return EmptyView(message: l10n.t('visibility.sessionChanged'));
    }
    final topInset = MediaQuery.paddingOf(context).top;
    if (widget.mode == 'popular') {
      return SkeletonCrossFade(
        loading: _loading,
        child: _buildResults(context, filtered: false, topInset: topInset),
      );
    }
    final filtered = _filter != _noGroupFilter;
    final social = SocialColors.of(context);
    final scheme = Theme.of(context).colorScheme;
    return Stack(
      fit: StackFit.expand,
      children: [
        SkeletonCrossFade(
          loading: _loading,
          child: _buildResults(
            context,
            filtered: filtered,
            topInset: topInset + 52,
          ),
        ),
        Positioned(
          left: 16,
          right: 16,
          top: topInset + 10,
          child: Row(
            mainAxisAlignment: MainAxisAlignment.end,
            children: [
              InkWell(
                onTap: _editFilters,
                borderRadius: BorderRadius.circular(999),
                child: Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 14,
                    vertical: 7,
                  ),
                  decoration: BoxDecoration(
                    color: filtered ? social.primarySoft : social.surfaceCard,
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Badge(
                        isLabelVisible: filtered,
                        smallSize: 7,
                        child: Icon(
                          Icons.tune_rounded,
                          size: 16,
                          color: filtered
                              ? scheme.primary
                              : scheme.onSurfaceVariant,
                        ),
                      ),
                      const SizedBox(width: 6),
                      Text(
                        l10n.t(
                          filtered
                              ? 'group.filter.active'
                              : 'group.filter.title',
                        ),
                        style: Theme.of(context).textTheme.labelMedium
                            ?.copyWith(
                              color: filtered
                                  ? scheme.primary
                                  : scheme.onSurfaceVariant,
                              fontWeight: FontWeight.w600,
                            ),
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }

  Widget _buildResults(
    BuildContext context, {
    required bool filtered,
    required double topInset,
  }) {
    final l10n = AppLocalizations.of(context);
    if (_loading) {
      return LoadingView(
        layout: SkeletonLayout.groups,
        top: topInset + 8,
        singleColumn: widget.mode == 'popular',
      );
    }
    if (_error != null) return ErrorView(error: _error!, onRetry: _load);
    if (_items.isEmpty && !_hasNext) {
      if (widget.mode == 'popular') {
        return EmptyView(
          message: l10n.t(widget.emptyMessageKey),
          actionLabel: l10n.t('common.retry'),
          onAction: _load,
        );
      }
      if (filtered) {
        return EmptyView(
          message: l10n.t('group.filter.empty'),
          actionLabel: l10n.t('group.filter.clear'),
          onAction: () {
            _filter = _noGroupFilter;
            _load();
          },
        );
      }
      final actionLabelKey = widget.emptyActionLabelKey;
      return EmptyView(
        message: l10n.t(widget.emptyMessageKey),
        actionLabel: actionLabelKey == null ? null : l10n.t(actionLabelKey),
        onAction: widget.onEmptyAction,
      );
    }
    return LayoutBuilder(
      builder: (context, constraints) {
        final columns = widget.mode == 'popular'
            ? 1
            : (constraints.maxWidth / 340).floor().clamp(1, 3);
        return RefreshIndicator(
          onRefresh: _load,
          edgeOffset: topInset,
          child: NotificationListener<ScrollNotification>(
            onNotification: (n) {
              if (n.metrics.pixels >= n.metrics.maxScrollExtent - 200) {
                unawaited(_loadMore());
              }
              return false;
            },
            child: CustomScrollView(
              physics: widget.mode == 'popular'
                  ? const AlwaysScrollableScrollPhysics()
                  : null,
              slivers: [
                SliverPadding(
                  padding: EdgeInsets.fromLTRB(16, topInset + 8, 16, 108),
                  sliver: SliverGrid.builder(
                    gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
                      crossAxisCount: columns,
                      mainAxisSpacing: 12,
                      crossAxisSpacing: 12,
                      mainAxisExtent: 204,
                    ),
                    itemCount: _items.length,
                    itemBuilder: (context, i) {
                      final g = _items[i];
                      final privacyLabel = g.privacyDesc.isNotEmpty
                          ? g.privacyDesc
                          : switch (g.privacy) {
                              'public' => l10n.t('group.privacy.public'),
                              'private' => l10n.t('group.privacy.private'),
                              'secret' => l10n.t('group.privacy.secret'),
                              _ => g.privacy,
                            };
                      return _GroupSocialCard(
                        group: g,
                        privacyLabel: privacyLabel,
                        onTap: () async {
                          await context.push('/groups/${g.slug}');
                          if (mounted && !_expired) await _load();
                        },
                      );
                    },
                  ),
                ),
                if (_hasNext)
                  SliverToBoxAdapter(
                    child: Padding(
                      padding: const EdgeInsets.all(16),
                      child: Center(
                        child: _loadingMore
                            ? const CircularProgressIndicator()
                            : OutlinedButton(
                                onPressed: _loadMore,
                                child: Text(l10n.t('common.more')),
                              ),
                      ),
                    ),
                  ),
              ],
            ),
          ),
        );
      },
    );
  }
}
