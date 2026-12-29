import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../../shared/i18n/app_localizations.dart';
import '../../../../shared/motion/skeleton.dart';
import '../../../../shared/providers/providers.dart';
import '../../../../shared/widgets/ui/surface_card.dart';
import '../../../groups/domain/group_models.dart';
import '../../domain/post_models.dart';

/// The two requests settle independently. SearchScreen replaces this subtree
/// on a session change so no snapshot can be reused by another account.
class DiscoverFeedSection extends ConsumerWidget {
  const DiscoverFeedSection({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final l10n = AppLocalizations.of(context);
    return Column(
      children: [
        _Section<V2Post>(
          title: l10n.t('account.posts.sort.popular'),
          empty: l10n.t('feed.empty'),
          load: () => ref.read(postsApiProvider).getTrending(limit: 4),
          card: (post) {
            final author = post.author.displayName.trim();
            return _Preview(
              title: author.isEmpty ? '@${post.author.username}' : author,
              body: post.content,
              icon: Icons.favorite_outline_rounded,
              count: '${post.stats.likesCount} ${l10n.t('post.stats.likes')}',
              onTap: () => context.push('/tweet/${post.postId}'),
            );
          },
        ),
        _Section<V2Group>(
          title: l10n.locale.languageCode.startsWith('zh')
              ? '推荐群组'
              : 'Recommended groups',
          empty: l10n.t('group.empty'),
          load: () => ref.read(groupsApiProvider).popular(limit: 4),
          card: (group) => _Preview(
            title: group.name,
            body: group.description,
            icon: Icons.groups_outlined,
            count: '${group.memberCount} ${l10n.t('group.members')}',
            onTap: () => context.push(
              group.slug.isEmpty
                  ? '/groups/discover'
                  : '/groups/${Uri.encodeComponent(group.slug)}',
            ),
          ),
        ),
      ],
    );
  }
}

class _Section<T> extends StatefulWidget {
  const _Section({
    required this.title,
    required this.empty,
    required this.load,
    required this.card,
  });

  final String title;
  final String empty;
  final Future<List<T>> Function() load;
  final Widget Function(T) card;

  @override
  State<_Section<T>> createState() => _SectionState<T>();
}

class _SectionState<T> extends State<_Section<T>>
    with AutomaticKeepAliveClientMixin {
  late Future<List<T>> _items = Future.sync(widget.load);

  @override
  bool get wantKeepAlive => true;

  @override
  Widget build(BuildContext context) {
    super.build(context);
    final l10n = AppLocalizations.of(context);
    return Padding(
      padding: const EdgeInsets.only(bottom: 16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(4, 2, 4, 10),
            child: Semantics(
              header: true,
              child: Text(
                widget.title,
                style: Theme.of(
                  context,
                ).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w600),
              ),
            ),
          ),
          FutureBuilder<List<T>>(
            future: _items,
            builder: (context, snapshot) {
              if (snapshot.connectionState != ConnectionState.done) {
                return Semantics(
                  label: l10n.t('common.loading'),
                  child: const ListTileSkeleton(),
                );
              }
              if (snapshot.hasError) {
                return SurfaceCard(
                  child: Row(
                    children: [
                      Expanded(child: Text(l10n.t('common.error'))),
                      Semantics(
                        label: widget.title,
                        child: TextButton.icon(
                          onPressed: () => setState(() {
                            _items = Future.sync(widget.load);
                          }),
                          icon: const Icon(Icons.refresh_rounded),
                          label: Text(l10n.t('common.retry')),
                        ),
                      ),
                    ],
                  ),
                );
              }
              final items = snapshot.requireData;
              if (items.isEmpty) {
                return SurfaceCard(child: Center(child: Text(widget.empty)));
              }
              return LayoutBuilder(
                builder: (context, constraints) {
                  final width = constraints.maxWidth;
                  final cardWidth = width >= 340 ? (width - 10) / 2 : width;
                  return Wrap(
                    spacing: 10,
                    runSpacing: 10,
                    children: [
                      for (final item in items.take(4))
                        SizedBox(width: cardWidth, child: widget.card(item)),
                    ],
                  );
                },
              );
            },
          ),
        ],
      ),
    );
  }
}

class _Preview extends StatelessWidget {
  const _Preview({
    required this.title,
    required this.body,
    required this.icon,
    required this.count,
    required this.onTap,
  });

  final String title;
  final String body;
  final IconData icon;
  final String count;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return Semantics(
      button: true,
      child: SurfaceCard(
        padding: const EdgeInsets.all(14),
        onTap: onTap,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              title,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.titleSmall?.copyWith(
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 6),
            Text(
              body.trim(),
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.bodyMedium,
            ),
            const SizedBox(height: 10),
            Row(
              children: [
                Icon(icon, size: 16, color: theme.colorScheme.primary),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    count,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.labelMedium?.copyWith(
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                  ),
                ),
                const Icon(Icons.chevron_right_rounded, size: 16),
              ],
            ),
          ],
        ),
      ),
    );
  }
}
