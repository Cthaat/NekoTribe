part of 'notifications_screen.dart';

extension _MailboxFilters on _NotificationsScreenState {
  void _setType(String? type) {
    _update(() {
      _type = type;
      _clientCategory = 'all';
      _items = [];
      _loading = true;
      _page = 1;
      _hasNext = false;
    });
    _load();
  }

  void _selectCategoryTab(String tab) {
    if (tab == 'unread') {
      if (_unreadOnly && _type == null && _clientCategory == 'all') return;
      _update(() {
        _clientCategory = 'all';
        _unreadOnly = true;
        _type = null;
        _items = [];
        _loading = true;
        _page = 1;
        _hasNext = false;
      });
      _load();
      return;
    }

    final needsReload = _unreadOnly || _type != null;
    _update(() {
      _clientCategory = tab;
      if (needsReload) {
        _unreadOnly = false;
        _type = null;
        _items = [];
        _loading = true;
        _page = 1;
        _hasNext = false;
      }
    });
    if (needsReload) {
      _load();
    }
  }

  List<V2Notification> get _visibleItems {
    if (_clientCategory == 'mentions') {
      return _items
          .where(
            (n) => const {
              'mention',
              'comment',
              'reply',
              'group_comment',
            }.contains(n.type),
          )
          .toList();
    }
    if (_clientCategory == 'system') {
      return _items
          .where(
            (n) => const {'system', 'login_alert', 'security'}.contains(n.type),
          )
          .toList();
    }
    return _items;
  }

  Widget _buildUnderlineTabs(BuildContext context, AppLocalizations l10n) {
    final activeTab = _unreadOnly ? 'unread' : _clientCategory;
    return Padding(
      padding: const EdgeInsets.fromLTRB(16, 8, 16, 6),
      child: LiquidGlassSegmentedControl<String>(
        height: 40,
        hasSelection: _type == null,
        selected: activeTab,
        options: [
          ('all', l10n.t('notification.tab.all')),
          ('unread', l10n.t('notification.tab.unread')),
          ('mentions', l10n.t('notification.tab.mentions')),
          ('system', l10n.t('notification.tab.system')),
        ],
        optionKeys: const {'unread': Key('notifications-filter-unread')},
        onSelect: _selectCategoryTab,
      ),
    );
  }

  Widget _filterMenu(AppLocalizations l10n) => PopupMenuButton<String>(
    tooltip: l10n.t('notification.filter'),
    icon: Icon(Icons.filter_list, semanticLabel: l10n.t('notification.filter')),
    onSelected: (value) {
      if (value == 'all') {
        _setType(null);
      } else {
        _setType(value);
      }
    },
    itemBuilder: (_) => [
      PopupMenuItem(
        value: 'all',
        child: Text(l10n.t('notification.filter.all_types')),
      ),
      PopupMenuItem(
        value: 'follow',
        child: Text(l10n.t('notification.filter.follows')),
      ),
      PopupMenuItem(
        value: 'like',
        child: Text(l10n.t('notification.filter.likes')),
      ),
      PopupMenuItem(
        value: 'comment',
        child: Text(l10n.t('notification.filter.comments')),
      ),
      PopupMenuItem(
        value: 'mention',
        child: Text(l10n.t('notification.filter.mentions')),
      ),
      PopupMenuItem(
        value: 'group',
        child: Text(l10n.t('notification.filter.groups')),
      ),
      PopupMenuItem(
        value: 'system',
        child: Text(l10n.t('notification.filter.system')),
      ),
    ],
  );
}
