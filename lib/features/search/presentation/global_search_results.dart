import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../core/network/api_exception.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/routing/auth_navigation.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../domain/global_search_page.dart';

const globalSearchEnabled = bool.fromEnvironment('NEKOTRIBE_GLOBAL_SEARCH');

class GlobalSearchResults extends ConsumerStatefulWidget {
  const GlobalSearchResults({super.key, required this.query});

  final String query;

  @override
  ConsumerState<GlobalSearchResults> createState() =>
      _GlobalSearchResultsState();
}

class _GlobalSearchResultsState extends ConsumerState<GlobalSearchResults> {
  final _sections = <SearchSection, Map<String, SearchHit>>{};
  Map<SearchSection, int> _counts = {};
  late final VoidCallback _stop;
  String? _cursor;
  Object? _error;
  bool _loading = false;
  bool _expired = false;

  @override
  void initState() {
    super.initState();
    final store = ref.read(tokenStoreProvider);
    _expired = store.isSessionChanging;
    _stop = store.listenSessionChanges(_expire);
    ref.listenManual(globalSearchApiProvider, (_, _) => _expire());
    _load();
  }

  @override
  void dispose() {
    _stop();
    super.dispose();
  }

  void _expire() {
    if (!mounted || _expired) return;
    setState(() {
      _expired = true;
      _sections.clear();
      _counts = {};
      _cursor = null;
      _error = null;
    });
  }

  Future<void> _load() async {
    if (_expired || _loading) return;
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final result = await ref
          .read(globalSearchApiProvider)
          .search(widget.query, cursor: _cursor);
      if (!mounted || _expired) return;
      if (_cursor != null && _cursor == result.nextCursor) {
        throw const FormatException('Repeated search cursor');
      }
      setState(() {
        _cursor = result.nextCursor;
        _counts = result.counts;
        for (final section in SearchSection.values) {
          final rows = _sections.putIfAbsent(section, () => {});
          for (final hit in result.sections[section]!) {
            rows[hit.id] = hit;
          }
        }
      });
    } catch (error) {
      if (!mounted || _expired) return;
      setState(() {
        _error = error;
        if (error is ApiException &&
            (error.isUnauthorized || error.isForbidden)) {
          _sections.clear();
          _counts = {};
        }
      });
    } finally {
      if (mounted && !_expired) setState(() => _loading = false);
    }
  }

  Future<void> _open(SearchSection section, SearchHit hit) async {
    if (_expired) return;
    final id = Uri.encodeComponent(hit.id);
    switch (section) {
      case SearchSection.posts:
        context.push('/posts/$id');
      case SearchSection.users:
        context.push('/users/$id');
      case SearchSection.tags:
        context.push('/tags/$id');
      case SearchSection.groups:
        if (!requireAuthenticatedAction(context, ref)) return;
        try {
          final group = await ref
              .read(groupsApiProvider)
              .getGroupById(int.parse(hit.id));
          if (!mounted || _expired || group.groupId.toString() != hit.id) {
            return;
          }
          context.push('/groups/${Uri.encodeComponent(group.slug)}');
        } catch (error) {
          if (mounted && !_expired) {
            ScaffoldMessenger.of(context).showSnackBar(
              SnackBar(content: Text(ErrorView.describe(context, error))),
            );
          }
        }
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return Scaffold(
      appBar: AppBar(
        title: Text(_expired ? l10n.t('search.global') : widget.query),
      ),
      body: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            maxWidth: AppBreakpoints.contentMaxWidth,
          ),
          child: _body(l10n),
        ),
      ),
    );
  }

  Widget _body(AppLocalizations l10n) {
    if (_expired) return EmptyView(message: l10n.t('search.session_changed'));
    if (_sections.values.every((rows) => rows.isEmpty)) {
      if (_loading) return const LoadingView();
      if (_error != null) return ErrorView(error: _error!, onRetry: _load);
      return EmptyView(message: l10n.t('search.empty'));
    }

    final entries = <(SearchSection, SearchHit?)>[
      for (final section in SearchSection.values)
        if (_sections[section]?.isNotEmpty ?? false) ...[
          (section, null),
          for (final hit in _sections[section]!.values) (section, hit),
        ],
    ];
    return ListView.builder(
      padding: const EdgeInsets.all(16),
      itemCount: entries.length + 1,
      itemBuilder: (context, index) {
        if (index == entries.length) {
          if (_loading) return const Center(child: CircularProgressIndicator());
          if (_error != null) return ErrorView(error: _error!, onRetry: _load);
          if (_cursor == null) return const SizedBox.shrink();
          return TextButton(
            onPressed: _load,
            child: Text(l10n.t('feed.load_more')),
          );
        }
        final (section, hit) = entries[index];
        if (hit == null) {
          final key = switch (section) {
            SearchSection.posts => 'search.posts',
            SearchSection.users => 'search.users',
            SearchSection.groups => 'group.title',
            SearchSection.tags => 'group.tags',
          };
          return Semantics(
            header: true,
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 10),
              child: Text(
                '${l10n.t(key)} (${_counts[section]})',
                style: Theme.of(context).textTheme.titleMedium,
              ),
            ),
          );
        }
        return SurfaceCard(
          margin: const EdgeInsets.only(bottom: 8),
          onTap: () => _open(section, hit),
          child: Text.rich(
            TextSpan(
              children: [
                for (final part in hit.parts)
                  TextSpan(
                    text: part.text,
                    style: part.matched
                        ? const TextStyle(fontWeight: FontWeight.bold)
                        : null,
                  ),
              ],
            ),
          ),
        );
      },
    );
  }
}
