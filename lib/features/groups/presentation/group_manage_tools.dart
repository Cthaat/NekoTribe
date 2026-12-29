part of 'group_manage_screen.dart';

extension _GroupManagementTools on _GroupManageScreenState {
  List<Widget> _managementActions(
    AppLocalizations l10n,
    V2Group? group,
    bool isOwner,
  ) => [
    if (!_loading &&
        _error == null &&
        group != null &&
        group.membership.status == 'active' &&
        _canManageGroup(group.membership.role))
      IconButton(
        icon: Icon(Icons.history, semanticLabel: l10n.t('group.audit.title')),
        tooltip: l10n.t('group.audit.title'),
        onPressed: () => Navigator.of(context).push<void>(
          MaterialPageRoute<void>(
            builder: (_) => GroupAuditLogScreen(groupId: group.groupId),
          ),
        ),
      ),
    if (!_loading &&
        _error == null &&
        group != null &&
        canUseGroupDrafts(group))
      if (MediaQuery.textScalerOf(context).scale(14) > 18 ||
          MediaQuery.sizeOf(context).width < 380)
        IconButton(
          tooltip: l10n.t('ai.groupDraft.title'),
          icon: const Icon(Icons.edit_note_outlined),
          onPressed: () => _openGroupDraft(group),
        )
      else
        TextButton.icon(
          icon: const Icon(Icons.edit_note_outlined),
          label: Text(l10n.t('ai.groupDraft.title')),
          onPressed: () => _openGroupDraft(group),
        ),
    if (ref.watch(b23AiReadingEnabledProvider) &&
        !_loading &&
        _error == null &&
        group != null &&
        group.membership.status == 'active' &&
        isOwner)
      IconButton(
        key: const Key('b23-group-knowledge-docs'),
        icon: Icon(
          Icons.menu_book_outlined,
          semanticLabel: l10n.t('b23.knowledge.open_action'),
        ),
        tooltip: l10n.t('b23.knowledge.open_action'),
        onPressed: () => unawaited(
          showB23GroupKnowledgeDocsSheet(
            context: context,
            groupId: group.groupId,
          ),
        ),
      ),
  ];

  void _openGroupDraft(V2Group group) {
    Navigator.of(context).push<void>(
      MaterialPageRoute<void>(
        builder: (_) =>
            AiGroupDraftScreen(groupId: group.groupId, slug: group.slug),
      ),
    );
  }
}
