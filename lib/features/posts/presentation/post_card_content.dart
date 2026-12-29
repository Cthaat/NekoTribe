part of 'post_card.dart';

mixin _PostCardContent on _PostCardController {
  bool get _isLongPlainText {
    if (_post.content.length > 320) return true;
    return '\n'.allMatches(_post.content).length >= 7;
  }

  List<Widget> _buildBodyAndExtras(
    BuildContext context,
    ThemeData theme,
    ColorScheme scheme,
    AppLocalizations l10n, {
    required bool expandPlainText,
    required double bodyFontSize,
  }) {
    return [
      if (_post.markdown case final source?) ...[
        const SizedBox(height: 8),
        PostMarkdownBody(source: source),
      ] else if (_post.content.isNotEmpty) ...[
        const SizedBox(height: 8),
        Builder(
          builder: (context) {
            final textChild =
                (!expandPlainText && _isLongPlainText && !_expandedText)
                ? Text(
                    _post.content,
                    maxLines: 8,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodyLarge?.copyWith(
                      fontSize: bodyFontSize,
                      height: expandPlainText ? 1.65 : 1.62,
                    ),
                  )
                : SelectableText(
                    _post.content,
                    style: theme.textTheme.bodyLarge?.copyWith(
                      fontSize: bodyFontSize,
                      height: expandPlainText ? 1.65 : 1.62,
                    ),
                  );
            if (AppMotion.reduced(context)) return textChild;
            return AnimatedSize(
              duration: AppMotion.baseOf(context),
              curve: AppMotion.curveOf(context),
              alignment: Alignment.topLeft,
              child: textChild,
            );
          },
        ),
        if (!expandPlainText && _isLongPlainText)
          Padding(
            padding: const EdgeInsets.only(top: 4),
            child: GestureDetector(
              onTap: () => setState(() => _expandedText = !_expandedText),
              child: Text(
                l10n.t(_expandedText ? 'post.show_less' : 'post.show_more'),
                style: theme.textTheme.labelMedium?.copyWith(
                  color: scheme.primary,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
          ),
      ],
      if (_post.tags.isNotEmpty || _post.location.isNotEmpty) ...[
        const SizedBox(height: AppGap.sm),
        Wrap(
          spacing: 6,
          runSpacing: 6,
          children: [
            if (_post.location.isNotEmpty)
              PillTag(icon: Icons.place_outlined, label: _post.location),
            for (final tag in _post.tags) PillTag(label: '#$tag'),
          ],
        ),
      ],
      ContentLinkPreview(content: _post.content, markdown: _post.markdown),
      if (_post.media.isNotEmpty) ...[
        const SizedBox(height: 10),
        _MediaGrid(media: _post.media),
      ],
      if (_post.poll case final poll?)
        PostPollCard(
          key: ValueKey((_post.postId, poll.pollId)),
          postId: _post.postId,
          poll: poll,
        ),
    ];
  }
}
