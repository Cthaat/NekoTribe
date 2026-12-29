part of 'post_card.dart';

class _QuotePostDialog extends StatefulWidget {
  const _QuotePostDialog({required this.l10n});

  final AppLocalizations l10n;

  @override
  State<_QuotePostDialog> createState() => _QuotePostDialogState();
}

class _QuotePostDialogState extends State<_QuotePostDialog> {
  late final TextEditingController _controller;

  @override
  void initState() {
    super.initState();
    _controller = TextEditingController();
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final l10n = widget.l10n;
    return AlertDialog(
      title: Text(l10n.t('post.quote.title')),
      content: TextField(
        controller: _controller,
        minLines: 3,
        maxLines: 6,
        decoration: InputDecoration(
          border: const OutlineInputBorder(),
          hintText: l10n.t('post.quote.hint'),
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: Text(l10n.t('common.cancel')),
        ),
        FilledButton(
          onPressed: () => Navigator.pop(context, _controller.text.trim()),
          child: Text(l10n.t('common.post')),
        ),
      ],
    );
  }
}
