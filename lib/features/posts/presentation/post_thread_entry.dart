part of 'post_detail_screen.dart';

class _PostThreadEntry extends StatelessWidget {
  const _PostThreadEntry({
    required this.post,
    required this.summaryPending,
    required this.onCompose,
    required this.onSummarize,
    required this.onTranslate,
    required this.onPostSummary,
  });

  final V2Post post;
  final bool summaryPending;
  final VoidCallback onCompose;
  final VoidCallback onSummarize;
  final VoidCallback? onTranslate;
  final VoidCallback? onPostSummary;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    return Padding(
      padding: const EdgeInsets.only(top: 10),
      child: Wrap(
        spacing: 8,
        runSpacing: 8,
        children: [
          ActionChip(
            backgroundColor: scheme.surfaceContainer,
            side: BorderSide.none,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(AppRadius.inner),
            ),
            avatar: Icon(Icons.reply_rounded, size: 16, color: scheme.primary),
            label: Text(
              l10n.t('post.replies.write'),
              style: theme.textTheme.labelMedium?.copyWith(
                fontWeight: FontWeight.w600,
              ),
            ),
            onPressed: onCompose,
          ),
          if (post.visibility == 'public' && post.content.trim().isNotEmpty)
            ActionChip(
              backgroundColor: scheme.surfaceContainer,
              side: BorderSide.none,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(AppRadius.inner),
              ),
              avatar: Icon(Icons.auto_awesome, size: 16, color: scheme.primary),
              label: Text(
                l10n.t(
                  summaryPending
                      ? 'common.loading'
                      : 'ai.writing.summarize_post',
                ),
                style: theme.textTheme.labelMedium?.copyWith(
                  fontWeight: FontWeight.w600,
                ),
              ),
              onPressed: summaryPending ? null : onSummarize,
            ),
          if (onTranslate != null && post.content.trim().isNotEmpty)
            ActionChip(
              key: const Key('b23-post-translate'),
              backgroundColor: scheme.surfaceContainer,
              side: BorderSide.none,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(AppRadius.inner),
              ),
              avatar: Icon(
                Icons.translate_rounded,
                size: 16,
                color: scheme.primary,
              ),
              label: Text(
                l10n.t('b23.translate.button'),
                style: theme.textTheme.labelMedium?.copyWith(
                  fontWeight: FontWeight.w600,
                ),
              ),
              onPressed: onTranslate,
            ),
          if (onPostSummary != null)
            ActionChip(
              key: const Key('b23-post-summary'),
              backgroundColor: scheme.surfaceContainer,
              side: BorderSide.none,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(AppRadius.inner),
              ),
              avatar: Icon(
                Icons.summarize_outlined,
                size: 16,
                color: scheme.primary,
              ),
              label: Text(
                l10n.t('b23.post_summary.button'),
                style: theme.textTheme.labelMedium?.copyWith(
                  fontWeight: FontWeight.w600,
                ),
              ),
              onPressed: onPostSummary,
            ),
        ],
      ),
    );
  }
}
