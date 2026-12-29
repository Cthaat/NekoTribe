part of 'chat_home_screen.dart';

class _ChannelDraft {
  const _ChannelDraft({
    required this.name,
    required this.isPrivate,
    this.category,
  });

  final String name;
  final bool isPrivate;
  final String? category;
}

class _CreateChannelDialog extends StatefulWidget {
  const _CreateChannelDialog({this.initial});

  final _ChannelDraft? initial;

  @override
  State<_CreateChannelDialog> createState() => _CreateChannelDialogState();
}

class _CreateChannelDialogState extends State<_CreateChannelDialog> {
  final _name = TextEditingController();
  final _category = TextEditingController();
  bool _isPrivate = false;
  bool get _nameTooLong => utf8.encode(_name.text.trim()).length > 100;
  bool get _categoryTooLong => utf8.encode(_category.text.trim()).length > 50;

  @override
  void initState() {
    super.initState();
    final initial = widget.initial;
    if (initial != null) {
      _name.text = initial.name;
      _category.text = initial.category ?? '';
      _isPrivate = initial.isPrivate;
    }
  }

  @override
  void dispose() {
    _name.dispose();
    _category.dispose();
    super.dispose();
  }

  void _submit() {
    final value = _name.text.trim();
    if (value.isEmpty || _nameTooLong || _categoryTooLong) return;
    Navigator.of(context).pop(
      _ChannelDraft(
        name: value,
        category: _category.text.trim(),
        isPrivate: _isPrivate,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return AlertDialog(
      title: Text(
        l10n.t(
          widget.initial == null ? 'chat.create_channel' : 'chat.edit_channel',
        ),
      ),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          TextField(
            key: const Key('chat-channel-name-field'),
            controller: _name,
            autofocus: true,
            decoration: InputDecoration(
              labelText: l10n.t('chat.channel_name'),
              errorText: _nameTooLong
                  ? l10n.t('chat.channel_name_limit')
                  : null,
            ),
            onChanged: (_) => setState(() {}),
            onSubmitted: (_) => _submit(),
          ),
          const SizedBox(height: 12),
          TextField(
            controller: _category,
            decoration: InputDecoration(
              labelText: l10n.t('chat.channel_category'),
              errorText: _categoryTooLong
                  ? l10n.t('chat.channel_category_limit')
                  : null,
            ),
            onChanged: (_) => setState(() {}),
            onSubmitted: (_) => _submit(),
          ),
          SwitchListTile(
            contentPadding: EdgeInsets.zero,
            title: Text(l10n.t('chat.private_channel')),
            value: _isPrivate,
            onChanged: (value) => setState(() => _isPrivate = value),
          ),
        ],
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: Text(l10n.t('common.cancel')),
        ),
        FilledButton(
          key: const Key('chat-channel-save-button'),
          onPressed:
              _name.text.trim().isEmpty || _nameTooLong || _categoryTooLong
              ? null
              : _submit,
          child: Text(
            l10n.t(widget.initial == null ? 'common.create' : 'common.save'),
          ),
        ),
      ],
    );
  }
}
