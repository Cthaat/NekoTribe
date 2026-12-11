import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/routing/auth_navigation.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/status_views.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../domain/global_search_page.dart';

const globalSearchEnabled = bool.fromEnvironment(
  'NEKOTRIBE_GLOBAL_SEARCH',
  defaultValue: true,
);

class GlobalSearchResults extends ConsumerStatefulWidget {
  const GlobalSearchResults({super.key, required this.query});

  final String query;

  @override
  ConsumerState<GlobalSearchResults> createState() =>
      _GlobalSearchResultsState();
}

class _GlobalSearchResultsState extends ConsumerState<GlobalSearchResults> {
  GlobalSearchPage? _page;
  late final VoidCallback _stop;
  String? _requestCursor;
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
    _load(null);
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
      _page = null;
      _requestCursor = null;
      _error = null;
    });
  }

  Future<void> _load(String? cursor) async {
    if (_expired || _loading) return;
    setState(() {
      _loading = true;
      _requestCursor = cursor;
      // Each response confirms visibility only for the hits on that page.
      _page = null;
      _error = null;
    });
    try {
      final result = await ref
          .read(globalSearchApiProvider)
          .search(widget.query, cursor: cursor);
      if (!mounted || _expired) return;
      if (cursor != null && cursor == result.nextCursor) {
        throw const FormatException('Repeated search cursor');
      }
      setState(() => _page = result);
    } catch (error) {
      if (!mounted || _expired) return;
      setState(() => _error = error);
    } finally {
      if (mounted && !_expired) setState(() => _loading = false);
    }
  }

  Future<void> _open(
    GlobalSearchPage page,
    SearchSection section,
    SearchHit hit,
  ) async {
    if (!identical(page, _page)) return;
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
          if (!mounted ||
              !identical(page, _page) ||
              group.groupId.toString() != hit.id) {
            return;
          }
          context.push('/groups/${Uri.encodeComponent(group.slug)}');
        } catch (error) {
          if (mounted && identical(page, _page)) {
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
    if (_loading) return const LoadingView();
    if (_error != null) {
      return ErrorView(error: _error!, onRetry: () => _load(_requestCursor));
    }
    final page = _page;
    if (page == null || page.sections.values.every((rows) => rows.isEmpty)) {
      return EmptyView(message: l10n.t('search.empty'));
    }

    final entries = <(SearchSection, SearchHit?)>[
      for (final section in SearchSection.values)
        if (page.sections[section]!.isNotEmpty) ...[
          (section, null),
          for (final hit in page.sections[section]!) (section, hit),
        ],
    ];
    return ListView.builder(
      padding: const EdgeInsets.all(16),
      itemCount: entries.length + (page.nextCursor == null ? 0 : 1),
      itemBuilder: (context, index) {
        if (index == entries.length) {
          return TextButton(
            onPressed: () => _load(page.nextCursor),
            child: Text(MaterialLocalizations.of(context).nextPageTooltip),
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
                '${l10n.t(key)} (${page.counts[section]})',
                style: Theme.of(context).textTheme.titleMedium,
              ),
            ),
          );
        }
        return SurfaceCard(
          margin: const EdgeInsets.only(bottom: 8),
          onTap: () => _open(page, section, hit),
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
