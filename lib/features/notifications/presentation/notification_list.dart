part of 'notifications_screen.dart';

extension _MailboxList on _NotificationsScreenState {
  Widget _notificationList(List<V2Notification> visible, double listInset) {
    return SkeletonCrossFade(
      loading: _loading,
      child: _loading
          ? ListView.separated(
              padding: EdgeInsets.fromLTRB(16, listInset + 8, 16, 108),
              itemCount: 6,
              separatorBuilder: (_, _) => const SizedBox(height: 10),
              itemBuilder: (_, _) => const SurfaceCard(
                padding: EdgeInsets.symmetric(horizontal: 14, vertical: 8),
                child: ListTileSkeleton(),
              ),
            )
          : _error != null
          ? ErrorView(error: _error!, onRetry: _load)
          : visible.isEmpty
          ? _MailboxEmpty(deleted: _showDeleted)
          : RefreshIndicator(
              onRefresh: () => _load(soft: true),
              edgeOffset: listInset,
              child: NotificationListener<ScrollNotification>(
                onNotification: (n) {
                  if (n.metrics.pixels >= n.metrics.maxScrollExtent - 200) {
                    unawaited(_loadMore());
                  }
                  return false;
                },
                child: ListView.builder(
                  padding: EdgeInsets.fromLTRB(16, listInset + 6, 16, 108),
                  itemCount: visible.length + (_hasNext ? 1 : 0),
                  itemBuilder: (_, i) {
                    if (i >= visible.length) {
                      return const Padding(
                        padding: EdgeInsets.all(24),
                        child: Center(child: CircularProgressIndicator()),
                      );
                    }
                    final n = visible[i];
                    final isExpanded = _expandedIds.contains(n.notificationId);
                    final card = _NotificationCard(
                      item: n,
                      isExpanded: isExpanded,
                      onExpand: () {
                        _update(() {
                          if (isExpanded) {
                            _expandedIds.remove(n.notificationId);
                          } else {
                            _expandedIds.add(n.notificationId);
                          }
                        });
                      },
                      onOpen: () => _onTap(n),
                      onRead: (read) => _setRead(n, read),
                      onDelete: () => _delete(n),
                      onRestore: () => _restore(n),
                    );
                    final itemChild = _collapsing.contains(n.notificationId)
                        ? const SizedBox.shrink()
                        : StaggeredEntrance(
                            index: i,
                            child: Padding(
                              padding: const EdgeInsets.only(bottom: 10),
                              child: ClipRRect(
                                borderRadius: BorderRadius.circular(
                                  AppRadius.card,
                                ),
                                child: card,
                              ),
                            ),
                          );
                    if (AppMotion.reduced(context)) {
                      return KeyedSubtree(
                        key: ValueKey(n.notificationId),
                        child: itemChild,
                      );
                    }
                    return AnimatedSize(
                      key: ValueKey(n.notificationId),
                      alignment: Alignment.topCenter,
                      duration: AppMotion.baseOf(context),
                      curve: AppMotion.curveOf(context),
                      child: itemChild,
                    );
                  },
                ),
              ),
            ),
    );
  }
}

class _MailboxEmpty extends StatelessWidget {
  const _MailboxEmpty({required this.deleted});
  final bool deleted;
  @override
  Widget build(BuildContext context) => EmptyView(
    message: AppLocalizations.of(
      context,
    ).t(deleted ? 'notification.trash_empty' : 'notification.empty'),
  );
}
