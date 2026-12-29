part of 'ai_group_draft_screen.dart';

class _GroupDraftReply extends StatelessWidget {
  const _GroupDraftReply({
    required this.message,
    required this.openPost,
    required this.onReview,
  });

  final GroupDraftMessage message;
  final void Function(int postId, {int? commentId}) openPost;
  final VoidCallback? onReview;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    String label(String name) => l10n.t('ai.groupDraft.$name');
    final theme = Theme.of(context);
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            SelectableText(
              message.sources.isEmpty ? label('staleDraft') : message.content,
            ),
            if (message.sources.isNotEmpty && message.modelVersion != null)
              Text(
                '${l10n.t('ai.modelVersion')} · ${message.modelVersion}',
                style: theme.textTheme.bodySmall,
              ),
            if (message.sources.isNotEmpty && message.configRevision != null)
              Text(
                l10n
                    .t('ai.replyConfigRevision')
                    .replaceAll('{revision}', '${message.configRevision}'),
                style: theme.textTheme.bodySmall,
              ),
            if (message.tools.isNotEmpty)
              Text(
                label('usedTools').replaceAll(
                  '{tools}',
                  message.tools
                      .map(label)
                      .join(l10n.locale.languageCode == 'en' ? ', ' : '、'),
                ),
                style: theme.textTheme.bodySmall,
              ),
            if (message.sources.isNotEmpty) ...[
              const SizedBox(height: 8),
              Text(label('sources'), style: theme.textTheme.labelMedium),
              Wrap(
                spacing: 6,
                children: [
                  for (final source in message.sources)
                    TextButton(
                      onPressed: () => openPost(
                        source.postId,
                        commentId: source.kind == 'comment' ? source.id : null,
                      ),
                      child: Text('${label(source.kind)} #${source.id}'),
                    ),
                ],
              ),
              OutlinedButton(onPressed: onReview, child: Text(label('review'))),
            ],
          ],
        ),
      ),
    );
  }
}
