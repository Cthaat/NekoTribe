part of 'group_manage_screen.dart';

extension _GroupMembers on _GroupManageScreenState {
  void _refreshMemberSearch() {
    if (mounted) _update(() {});
  }

  List<V2GroupMember> get _pendingMembers {
    return _members.where((member) => member.status == 'pending').toList();
  }

  List<V2GroupMember> get _managedMembers {
    final query = _memberSearch.text.trim().toLowerCase();
    final activeMembers = _members
        .where((member) => member.status != 'pending')
        .toList();
    if (query.isEmpty) return activeMembers;
    return activeMembers.where((member) {
      final displayName = member.user.displayName.isEmpty
          ? member.user.username
          : member.user.displayName;
      return displayName.toLowerCase().contains(query) ||
          member.user.username.toLowerCase().contains(query);
    }).toList();
  }

  Future<void> _loadMoreMembers() async {
    final group = _group;
    if (group == null || _membersLoadingMore || !_membersHasNext || _loading) {
      return;
    }
    final revision = ++_membersRevision;
    _update(() => _membersLoadingMore = true);
    try {
      final next = _membersPage + 1;
      final page = await ref
          .read(groupsApiProvider)
          .members(group.groupId, page: next);
      if (!mounted || revision != _membersRevision) return;
      _update(() {
        _members = {
          for (final member in _members) member.memberId: member,
          for (final member in page.items) member.memberId: member,
        }.values.toList();
        _membersPage = next;
        _membersHasNext = page.hasNext;
        _membersLoadingMore = false;
      });
    } catch (e) {
      if (!mounted || revision != _membersRevision) return;
      _update(() => _membersLoadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _reloadMembers() async {
    if (!mounted) return;
    final group = _group;
    if (group == null || _loading) return;
    final revision = ++_membersRevision;
    _update(() => _membersLoadingMore = true);
    final pages = _membersPage.clamp(1, 50);
    try {
      final api = ref.read(groupsApiProvider);
      final all = <int, V2GroupMember>{};
      var hasNext = false;
      var lastPage = 1;
      for (var p = 1; p <= pages; p++) {
        final page = await api.members(group.groupId, page: p);
        if (!mounted || revision != _membersRevision) return;
        for (final member in page.items) {
          all[member.memberId] = member;
        }
        hasNext = page.hasNext;
        lastPage = p;
        if (!page.hasNext) break;
      }
      _update(() {
        _members = all.values.toList();
        _membersPage = lastPage;
        _membersHasNext = hasNext;
        _membersLoadingMore = false;
      });
    } catch (e) {
      if (!mounted || revision != _membersRevision) return;
      _update(() => _membersLoadingMore = false);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _changeMemberRole(V2GroupMember member, String role) async {
    if (_group == null) return;
    try {
      await ref
          .read(groupsApiProvider)
          .changeMemberRole(
            groupId: _group!.groupId,
            userId: member.user.userId,
            role: role,
          );
      await _reloadMembers();
      if (!mounted) return;
      final l10n = AppLocalizations.of(context);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('group.member_updated'))));
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _approveMember(V2GroupMember member, bool approved) async {
    if (_group == null) return;
    try {
      await ref
          .read(groupsApiProvider)
          .approveMember(
            groupId: _group!.groupId,
            memberId: member.memberId,
            approved: approved,
          );
      await _reloadMembers();
      if (!mounted) return;
      final l10n = AppLocalizations.of(context);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            approved
                ? l10n.t('group.member_approved')
                : l10n.t('group.member_rejected'),
          ),
        ),
      );
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _transferOwnership(V2GroupMember member) async {
    if (_group == null) return;
    try {
      await ref
          .read(groupsApiProvider)
          .transferOwnership(
            groupId: _group!.groupId,
            newOwnerId: member.user.userId,
          );
      await _load();
      if (!mounted) return;
      final l10n = AppLocalizations.of(context);
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('group.ownership_transferred'))),
      );
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _muteMember(V2GroupMember member) async {
    if (_group == null) return;
    try {
      await ref
          .read(groupsApiProvider)
          .muteMember(
            groupId: _group!.groupId,
            userId: member.user.userId,
            durationHours: 24,
          );
      await _reloadMembers();
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _unmuteMember(V2GroupMember member) async {
    if (_group == null) return;
    try {
      await ref
          .read(groupsApiProvider)
          .unmuteMember(groupId: _group!.groupId, userId: member.user.userId);
      await _reloadMembers();
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _removeMember(V2GroupMember member) async {
    if (_group == null) return;
    try {
      await ref
          .read(groupsApiProvider)
          .removeMember(groupId: _group!.groupId, userId: member.user.userId);
      await _reloadMembers();
      if (!mounted) return;
      final l10n = AppLocalizations.of(context);
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('group.member_removed'))));
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  List<Widget> _memberSettings(
    AppLocalizations l10n,
    ThemeData theme,
    bool isOwner,
  ) {
    final pendingMembers = _pendingMembers;
    final managedMembers = _managedMembers;
    return [
      Text(
        l10n.t('group.members_title'),
        style: theme.textTheme.titleSmall?.copyWith(
          fontWeight: FontWeight.w700,
        ),
      ),
      const SizedBox(height: 8),
      if (pendingMembers.isNotEmpty) ...[
        Text(
          l10n.t('group.pending_members'),
          style: theme.textTheme.titleSmall?.copyWith(
            fontWeight: FontWeight.w700,
          ),
        ),
        const SizedBox(height: 8),
        Container(
          decoration: BoxDecoration(
            color: theme.cardTheme.color,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: theme.dividerColor),
          ),
          child: Column(
            children: [
              for (var i = 0; i < pendingMembers.length; i++) ...[
                if (i > 0)
                  Divider(height: 1, indent: 60, color: theme.dividerColor),
                _PendingMemberRow(
                  member: pendingMembers[i],
                  onApprove: () => _approveMember(pendingMembers[i], true),
                  onReject: () => _approveMember(pendingMembers[i], false),
                ),
              ],
            ],
          ),
        ),
        const SizedBox(height: 16),
      ],
      TextField(
        key: const Key('group-member-search-field'),
        controller: _memberSearch,
        decoration: InputDecoration(
          labelText: l10n.t('group.member_search'),
          prefixIcon: const Icon(Icons.search),
        ),
      ),
      const SizedBox(height: 8),
      Container(
        decoration: BoxDecoration(
          color: theme.cardTheme.color,
          borderRadius: BorderRadius.circular(14),
          border: Border.all(color: theme.dividerColor),
        ),
        child: Column(
          children: [
            for (var i = 0; i < managedMembers.length; i++) ...[
              if (i > 0)
                Divider(height: 1, indent: 60, color: theme.dividerColor),
              _MemberRow(
                member: managedMembers[i],
                actorRole: _group?.membership.role,
                onRoleSelected: (role) =>
                    _changeMemberRole(managedMembers[i], role),
                onMute: () => _muteMember(managedMembers[i]),
                onUnmute: () => _unmuteMember(managedMembers[i]),
                onRemove: () => _removeMember(managedMembers[i]),
                canTransferOwnership:
                    isOwner &&
                    _group?.membership.status == 'active' &&
                    managedMembers[i].role != 'owner' &&
                    managedMembers[i].status == 'active',
                onTransferOwnership: () =>
                    _transferOwnership(managedMembers[i]),
              ),
            ],
            if (managedMembers.isEmpty)
              Padding(
                padding: const EdgeInsets.all(16),
                child: Text(l10n.t('group.empty_members')),
              ),
          ],
        ),
      ),
      if (_membersHasNext) ...[
        const SizedBox(height: 12),
        OutlinedButton(
          key: const Key('group-manage-members-load-more'),
          onPressed: _membersLoadingMore ? null : _loadMoreMembers,
          child: _membersLoadingMore
              ? const SizedBox.square(
                  dimension: 18,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              : Text(l10n.t('common.more')),
        ),
      ],
    ];
  }
}
