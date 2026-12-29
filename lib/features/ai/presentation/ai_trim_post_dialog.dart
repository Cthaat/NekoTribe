part of 'ai_writing_screen.dart';

class _ShortenPostDialog extends StatefulWidget {
  const _ShortenPostDialog({required this.original, required this.embedded});

  final String original;
  final bool embedded;

  @override
  State<_ShortenPostDialog> createState() => _ShortenPostDialogState();
}

class _ShortenPostDialogState extends State<_ShortenPostDialog> {
  late final _text = TextEditingController(text: widget.original);

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final length = _text.text.length;
    final valid = length <= 280 && _text.text.trim().isNotEmpty;
    return AlertDialog(
      scrollable: true,
      title: Text(l10n.t('ai.writing.edit_post')),
      content: TextField(
        key: const Key('ai-post-edit-text'),
        controller: _text,
        minLines: 3,
        maxLines: 6,
        onChanged: (_) => setState(() {}),
        decoration: InputDecoration(
          labelText: l10n.t('ai.writing.post_draft'),
          helperText: l10n.t('ai.writing.post_too_long'),
          helperMaxLines: 3,
          counterText: '$length / 280',
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.of(context).pop(),
          child: Text(l10n.t('common.cancel')),
        ),
        FilledButton(
          key: const Key('ai-post-apply'),
          onPressed: valid ? () => Navigator.of(context).pop(_text.text) : null,
          child: Text(
            l10n.t(
              widget.embedded
                  ? 'ai.writing.apply_to_composer'
                  : 'ai.writing.use_as_post',
            ),
          ),
        ),
      ],
    );
  }
}
