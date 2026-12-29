part of 'group_manage_screen.dart';

extension _GroupInvites on _GroupManageScreenState {
  Future<void> _createInvite() async {
    if (_group == null) return;
    try {
      final invite = await ref.read(groupsApiProvider).createInvite(
        _group!.groupId,
        {
          'max_uses': _positiveInt(_inviteMaxUses.text, fallback: 100),
          'expire_hours': _positiveInt(_inviteExpireHours.text, fallback: 168),
        },
      );
      if (!mounted) return;
      final l10n = AppLocalizations.of(context);
      final code = invite.inviteCode?.trim();
      if (code != null && code.isNotEmpty) {
        await showLiquidGlassDialog<void>(
          context: context,
          builder: (dialogContext) => LiquidGlassAlertContent(
            title: Text(l10n.t('group.invite_created')),
            content: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                SelectableText(
                  code,
                  style: Theme.of(dialogContext).textTheme.titleMedium
                      ?.copyWith(fontWeight: FontWeight.w700),
                ),
                const SizedBox(height: 8),
                Text(
                  l10n.t('group.invite_code_hint'),
                  style: Theme.of(dialogContext).textTheme.bodySmall,
                ),
              ],
            ),
            actions: [
              TextButton(
                onPressed: () async {
                  await Clipboard.setData(ClipboardData(text: code));
                  if (!dialogContext.mounted) return;
                  Navigator.of(dialogContext).pop();
                  if (!mounted) return;
                  ScaffoldMessenger.of(context).showSnackBar(
                    SnackBar(content: Text(l10n.t('group.invite_copied'))),
                  );
                },
                child: Text(l10n.t('common.copy')),
              ),
              FilledButton(
                onPressed: () => Navigator.of(dialogContext).pop(),
                child: Text(l10n.t('common.done')),
              ),
            ],
          ),
        );
      } else {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(l10n.t('group.invite_created'))));
      }
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    }
  }

  Future<void> _inviteRecipient(V2Group group) async {
    final l10n = AppLocalizations.of(context);
    final hours = int.tryParse(_inviteExpireHours.text.trim());
    if (hours == null || hours < 1 || hours > 8760) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('group.invite_recipient.invalid_hours'))),
      );
      return;
    }
    final sent = await showLiquidGlassDialog<bool>(
      context: context,
      barrierDismissible: false,
      builder: (_) => GroupInviteRecipientDialog(
        groupId: group.groupId,
        expireHours: hours,
      ),
    );
    if (sent != true || !mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(l10n.t('group.invite_recipient.sent'))),
    );
  }

  List<Widget> _invitationSettings(AppLocalizations l10n, V2Group? group) {
    final save = FilledButton.icon(
      onPressed: _saving ? null : _save,
      icon: _saving
          ? const SizedBox(
              height: 16,
              width: 16,
              child: CircularProgressIndicator(strokeWidth: 2),
            )
          : const Icon(Icons.save_outlined),
      label: Text(l10n.t('common.save')),
    );
    final create = OutlinedButton.icon(
      onPressed: _createInvite,
      icon: const Icon(Icons.mail_outline),
      label: Text(l10n.t('group.create_invite')),
    );
    return [
      const SizedBox(height: 12),
      Row(
        children: [
          Expanded(
            child: TextField(
              key: const Key('group-manage-invite-max-uses-field'),
              controller: _inviteMaxUses,
              keyboardType: TextInputType.number,
              decoration: InputDecoration(
                labelText: l10n.t('group.invite_max_uses'),
              ),
            ),
          ),
          const SizedBox(width: 10),
          Expanded(
            child: TextField(
              key: const Key('group-manage-invite-expire-hours-field'),
              controller: _inviteExpireHours,
              keyboardType: TextInputType.number,
              decoration: InputDecoration(
                labelText: l10n.t('group.invite_expire_hours'),
              ),
            ),
          ),
        ],
      ),
      const SizedBox(height: 14),
      if (MediaQuery.textScalerOf(context).scale(14) > 18) ...[
        save,
        const SizedBox(height: 10),
        create,
      ] else
        Row(
          children: [
            Expanded(child: save),
            const SizedBox(width: 10),
            Expanded(child: create),
          ],
        ),
      if (group != null &&
          group.membership.status == 'active' &&
          _canManageGroup(group.membership.role)) ...[
        OutlinedButton.icon(
          key: const Key('group-manage-invite-recipient'),
          icon: const Icon(Icons.person_add_outlined),
          label: Text(l10n.t('group.invite_recipient.title')),
          onPressed: () => _inviteRecipient(group),
        ),
        OutlinedButton.icon(
          key: const Key('group-manage-invite-history'),
          icon: const Icon(Icons.mark_email_read_outlined),
          label: Text(l10n.t('group.invite_history.title')),
          onPressed: () => Navigator.of(context).push<void>(
            MaterialPageRoute<void>(
              builder: (_) => GroupInviteHistoryScreen(groupId: group.groupId),
            ),
          ),
        ),
      ],
      const SizedBox(height: 24),
    ];
  }
}

int _positiveInt(String value, {required int fallback}) {
  final parsed = int.tryParse(value.trim());
  if (parsed == null || parsed < 1) return fallback;
  return parsed;
}
