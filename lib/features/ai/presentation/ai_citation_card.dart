part of 'ai_writing_screen.dart';

class _AiCitationCard extends StatelessWidget {
  const _AiCitationCard({
    required this.citations,
    required this.busy,
    required this.openGroup,
    required this.openTerms,
  });

  final List<AiKnowledgeCitation> citations;
  final bool busy;
  final ValueChanged<AiKnowledgeCitation> openGroup;
  final void Function(AiKnowledgeCitation, String) openTerms;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final l10n = AppLocalizations.of(context);
    final citationStyle = TextButton.styleFrom(
      backgroundColor: theme.colorScheme.secondaryContainer.withValues(
        alpha: 0.7,
      ),
      foregroundColor: theme.colorScheme.onSecondaryContainer,
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
      minimumSize: Size.zero,
      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
      shape: const StadiumBorder(),
      textStyle: theme.textTheme.labelMedium,
    );
    return Wrap(
      spacing: 6,
      runSpacing: 6,
      children: [
        for (final source in citations)
          if (source.docId != null)
            _documentCitation(context, source, l10n)
          else if (source.kind == 'terms')
            _termsCitation(source, l10n, citationStyle)
          else if (source.kind == 'group_post' ||
              source.kind == 'group_comment')
            TextButton(
              style: citationStyle,
              onPressed: busy ? null : () => openGroup(source),
              child: Text(
                '${l10n.t('ai.knowledge.${source.kind}')} #${source.id}',
              ),
            )
          else if (source.kind == 'post' || source.postId != null)
            TextButton(
              style: citationStyle,
              onPressed: () => context.push(
                '/posts/${source.postId ?? source.id}${source.kind == 'comment' ? '?comment=${source.id}' : ''}',
              ),
              child: Text(
                '${l10n.t(source.kind == 'post' ? 'ai.knowledge.post' : 'ai.knowledge.comment')} #${source.id}',
              ),
            )
          else
            PillTag(label: '${l10n.t('ai.knowledge.comment')} #${source.id}'),
      ],
    );
  }

  Widget _documentCitation(
    BuildContext context,
    AiKnowledgeCitation source,
    AppLocalizations l10n,
  ) {
    final label = l10n
        .t('ai.knowledge.group_knowledge_doc')
        .replaceAll('{id}', '${source.docId}')
        .replaceAll('{revision}', '${source.revision}');
    return Text(label, style: Theme.of(context).textTheme.labelMedium);
  }

  Widget _termsCitation(
    AiKnowledgeCitation source,
    AppLocalizations l10n,
    ButtonStyle style,
  ) {
    final title = '${l10n.t('ai.knowledge.terms')} #${source.id}';
    if (source.version == null) return PillTag(label: title);
    return TextButton(
      style: style,
      onPressed: () => openTerms(source, title),
      child: Text(title),
    );
  }
}
