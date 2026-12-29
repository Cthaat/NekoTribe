part of 'moderation_screen.dart';

class _ContentTab extends ConsumerStatefulWidget {
  const _ContentTab();

  @override
  ConsumerState<_ContentTab> createState() => _ContentTabState();
}

class _ContentTabState extends _ContentController {
  @override
  Widget build(BuildContext context) {
    super.build(context);
    ref.listen(authRepositoryProvider, (_, auth) {
      if (!identical(_auth, auth)) _expire();
    });
    ref.listen(moderationApiProvider, (_, api) {
      if (!identical(_api, api)) _expire();
    });
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    if (_expired) {
      return EmptyView(message: l10n.t('visibility.sessionChanged'));
    }
    String optionLabel(String category, String option) => option == 'all'
        ? l10n.t('common.all')
        : category == 'reason'
        ? _moderationReasonLabel(l10n, option)
        : l10n.t('moderation.content.option.$option');

    final social = SocialColors.of(context);
    final filterBorder = OutlineInputBorder(
      borderRadius: BorderRadius.circular(AppRadius.inner),
      borderSide: BorderSide.none,
    );

    Widget select(
      String category,
      String value,
      List<String> options,
      ValueChanged<String> update,
    ) {
      return DropdownButtonFormField<String>(
        key: Key('moderation-content-$category'),
        initialValue: value,
        isExpanded: true,
        decoration: InputDecoration(
          labelText: l10n.t('moderation.content.filter.$category'),
          filled: true,
          fillColor: social.surfaceSubtle,
          contentPadding: const EdgeInsets.symmetric(
            horizontal: 14,
            vertical: 10,
          ),
          border: filterBorder,
          enabledBorder: filterBorder,
          focusedBorder: filterBorder,
        ),
        items: [
          for (final option in options)
            DropdownMenuItem(
              value: option,
              child: Text(optionLabel(category, option)),
            ),
        ],
        onChanged: (next) {
          if (!_current || next == null || next == value) return;
          setState(() => update(next));
          _load();
        },
      );
    }

    return Column(
      children: [
        SurfaceCard(
          radius: AppRadius.card,
          margin: const EdgeInsets.fromLTRB(
            AppGap.lg,
            AppGap.md,
            AppGap.lg,
            AppGap.sm,
          ),
          padding: const EdgeInsets.fromLTRB(
            AppGap.md,
            AppGap.md,
            AppGap.md,
            0,
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              select('status', _status, [
                'all',
                'pending',
                'approved',
                'rejected',
                'flagged',
                'removed',
                'restored',
              ], (value) => _status = value),
              Theme(
                data: theme.copyWith(dividerColor: Colors.transparent),
                child: ExpansionTile(
                  title: Text(l10n.t('moderation.content.filters')),
                  tilePadding: const EdgeInsets.symmetric(
                    horizontal: AppGap.sm,
                  ),
                  childrenPadding: const EdgeInsets.only(bottom: AppGap.md),
                  children: [
                    ConstrainedBox(
                      constraints: BoxConstraints(
                        maxHeight: MediaQuery.sizeOf(context).height * 0.30,
                      ),
                      child: SingleChildScrollView(
                        child: Column(
                          children: [
                            TextField(
                              controller: _searchController,
                              decoration: InputDecoration(
                                labelText: l10n.t('moderation.content.search'),
                              ),
                              onSubmitted: (_) => _load(),
                            ),
                            const SizedBox(height: AppGap.md),
                            select('priority', _priority, [
                              'all',
                              'low',
                              'normal',
                              'high',
                              'urgent',
                            ], (value) => _priority = value),
                            const SizedBox(height: AppGap.md),
                            select('reason', _reason, [
                              'all',
                              'spam',
                              'harassment',
                              'hate',
                              'violence',
                              'adult',
                              'misinformation',
                              'copyright',
                              'other',
                            ], (value) => _reason = value),
                            const SizedBox(height: AppGap.md),
                            select('date', _dateRange, [
                              'all',
                              'today',
                              'yesterday',
                              'week',
                              'month',
                            ], (value) => _dateRange = value),
                            const SizedBox(height: AppGap.md),
                            select('sort', _sort, [
                              'newest',
                              'oldest',
                              'most_reports',
                              'most_engagement',
                            ], (value) => _sort = value),
                          ],
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
        Expanded(
          child: Stack(
            children: [
              Positioned.fill(
                child: _loading
                    ? const LoadingView()
                    : _error != null
                    ? ErrorView(error: _error!, onRetry: _load)
                    : _items.isEmpty
                    ? EmptyView(message: l10n.t('moderation.content.empty'))
                    : RefreshIndicator(
                        onRefresh: _load,
                        child: ListView.builder(
                          padding: EdgeInsets.fromLTRB(
                            16,
                            4,
                            16,
                            _selectedPosts.isNotEmpty ? 96 : 16,
                          ),
                          itemCount: _items.length + (_hasNext ? 1 : 0),
                          itemBuilder: (_, i) {
                            if (i >= _items.length) {
                              if (!_loadingMore) {
                                WidgetsBinding.instance.addPostFrameCallback((
                                  _,
                                ) {
                                  _loadMore();
                                });
                              }
                              return const Padding(
                                padding: EdgeInsets.symmetric(vertical: 16),
                                child: Center(
                                  child: SizedBox.square(
                                    dimension: 24,
                                    child: CircularProgressIndicator(
                                      strokeWidth: 2,
                                    ),
                                  ),
                                ),
                              );
                            }
                            final item = _items[i];
                            final assignee = item.assignedTo;
                            final assignable =
                                item.status == 'pending' ||
                                item.status == 'flagged';
                            return Padding(
                              padding: const EdgeInsets.only(bottom: 12),
                              child: Container(
                                padding: const EdgeInsets.all(14),
                                decoration: BoxDecoration(
                                  color: theme.cardTheme.color,
                                  borderRadius: BorderRadius.circular(14),
                                  border: Border.all(color: theme.dividerColor),
                                ),
                                child: Column(
                                  crossAxisAlignment: CrossAxisAlignment.start,
                                  children: [
                                    Row(
                                      children: [
                                        AppAvatar(
                                          url: item.author.avatarUrl,
                                          size: 32,
                                        ),
                                        const SizedBox(width: 10),
                                        Expanded(
                                          child: Text(
                                            item.author.displayName.isEmpty
                                                ? item.author.username
                                                : item.author.displayName,
                                            style: theme.textTheme.titleSmall
                                                ?.copyWith(
                                                  fontWeight: FontWeight.w700,
                                                ),
                                            maxLines: 1,
                                            overflow: TextOverflow.ellipsis,
                                          ),
                                        ),
                                        Checkbox(
                                          key: Key(
                                            'moderation-select-${item.postId}',
                                          ),
                                          semanticLabel:
                                              '${l10n.t('moderation.bulk.select_post')} ${item.postId}',
                                          value: _selectedPosts.contains(
                                            item.postId,
                                          ),
                                          onChanged:
                                              _applying ||
                                                  (_selectedPosts.length >=
                                                          100 &&
                                                      !_selectedPosts.contains(
                                                        item.postId,
                                                      ))
                                              ? null
                                              : (selected) {
                                                  if (!_current) return;
                                                  setState(() {
                                                    if (selected == true) {
                                                      _selectedPosts.add(
                                                        item.postId,
                                                      );
                                                    } else {
                                                      _selectedPosts.remove(
                                                        item.postId,
                                                      );
                                                    }
                                                  });
                                                },
                                        ),
                                      ],
                                    ),
                                    const SizedBox(height: 8),
                                    Wrap(
                                      crossAxisAlignment:
                                          WrapCrossAlignment.center,
                                      spacing: 8,
                                      children: [
                                        Text(
                                          assignee == null
                                              ? l10n.t(
                                                  'moderation.assignment.unassigned',
                                                )
                                              : '${l10n.t('moderation.assignment.owner')} ${assignee.displayName.isEmpty ? assignee.username : assignee.displayName}',
                                        ),
                                        if (assignable &&
                                            (assignee == null ||
                                                assignee.userId == _reviewerId))
                                          OutlinedButton(
                                            key: Key(
                                              'moderation-assignment-${item.postId}',
                                            ),
                                            onPressed: _applying
                                                ? null
                                                : () => _resolve(
                                                    item,
                                                    assignee == null
                                                        ? 'claim'
                                                        : 'release',
                                                  ),
                                            child: Text(
                                              l10n.t(
                                                assignee == null
                                                    ? 'moderation.assignment.claim'
                                                    : 'moderation.assignment.release',
                                              ),
                                            ),
                                          ),
                                      ],
                                    ),
                                    Text(
                                      item.content,
                                      style: theme.textTheme.bodyMedium,
                                      maxLines: 4,
                                      overflow: TextOverflow.ellipsis,
                                    ),
                                    const SizedBox(height: 8),
                                    Wrap(
                                      spacing: 6,
                                      runSpacing: 6,
                                      children: [
                                        Container(
                                          padding: const EdgeInsets.symmetric(
                                            horizontal: 8,
                                            vertical: 3,
                                          ),
                                          decoration: BoxDecoration(
                                            color: theme.colorScheme.error
                                                .withValues(alpha: 0.1),
                                            borderRadius: BorderRadius.circular(
                                              999,
                                            ),
                                          ),
                                          child: Text(
                                            '${l10n.t('moderation.content.reports')} ${item.reportCount}',
                                            style: theme.textTheme.labelSmall
                                                ?.copyWith(
                                                  color:
                                                      theme.colorScheme.error,
                                                  fontWeight: FontWeight.w600,
                                                ),
                                          ),
                                        ),
                                        ...item.reportReasons.map(
                                          (r) => Container(
                                            padding: const EdgeInsets.symmetric(
                                              horizontal: 8,
                                              vertical: 3,
                                            ),
                                            decoration: BoxDecoration(
                                              color: theme
                                                  .colorScheme
                                                  .onSurfaceVariant
                                                  .withValues(alpha: 0.1),
                                              borderRadius:
                                                  BorderRadius.circular(999),
                                            ),
                                            child: Text(
                                              _moderationReasonLabel(l10n, r),
                                              style: theme.textTheme.labelSmall,
                                            ),
                                          ),
                                        ),
                                        if (item.sentimentSignal
                                            case final signal?)
                                          DecoratedBox(
                                            decoration: BoxDecoration(
                                              color: theme
                                                  .colorScheme
                                                  .surfaceContainerHighest,
                                              borderRadius:
                                                  BorderRadius.circular(999),
                                            ),
                                            child: Padding(
                                              padding:
                                                  const EdgeInsets.symmetric(
                                                    horizontal: 8,
                                                    vertical: 3,
                                                  ),
                                              child: Text(
                                                l10n
                                                    .t(
                                                      'moderation.content.sentiment',
                                                    )
                                                    .replaceAll(
                                                      '{label}',
                                                      l10n.t(
                                                        'moderation.content.sentiment.${signal.label.name}',
                                                      ),
                                                    )
                                                    .replaceAll(
                                                      '{confidence}',
                                                      NumberFormat.percentPattern(
                                                        l10n
                                                            .locale
                                                            .languageCode,
                                                      ).format(
                                                        signal.confidence,
                                                      ),
                                                    ),
                                                style:
                                                    theme.textTheme.labelSmall,
                                              ),
                                            ),
                                          ),
                                      ],
                                    ),
                                    Align(
                                      alignment: Alignment.centerLeft,
                                      child: ModerationAdviceButton(
                                        kind: 'post',
                                        targetId: item.postId,
                                      ),
                                    ),
                                    if (_status == 'pending') ...[
                                      const SizedBox(height: 12),
                                      Row(
                                        children: [
                                          Expanded(
                                            child: OutlinedButton(
                                              key: Key(
                                                'moderation-content-reject-${item.postId}',
                                              ),
                                              onPressed: _applying
                                                  ? null
                                                  : () => _resolve(
                                                      item,
                                                      'reject',
                                                    ),
                                              style: OutlinedButton.styleFrom(
                                                foregroundColor:
                                                    theme.colorScheme.error,
                                              ),
                                              child: Text(
                                                l10n.t('moderation.reject'),
                                              ),
                                            ),
                                          ),
                                          const SizedBox(width: 8),
                                          Expanded(
                                            child: FilledButton(
                                              key: Key(
                                                'moderation-content-approve-${item.postId}',
                                              ),
                                              onPressed: _applying
                                                  ? null
                                                  : () => _resolve(
                                                      item,
                                                      'approve',
                                                    ),
                                              child: Text(
                                                l10n.t('moderation.approve'),
                                              ),
                                            ),
                                          ),
                                        ],
                                      ),
                                    ],
                                  ],
                                ),
                              ),
                            );
                          },
                        ),
                      ),
              ),
              Positioned(
                left: 16,
                right: 16,
                bottom: 16,
                child: Center(
                  child: FloatingContextHud(
                    visible: _selectedPosts.isNotEmpty,
                    count: _selectedPosts.length,
                    clearLabel: l10n.t('common.cancel'),
                    onClear: _applying
                        ? null
                        : () => setState(_selectedPosts.clear),
                    action: FilledButton(
                      onPressed: _applying || _loading ? null : _resolveBulk,
                      child: Text(
                        '${l10n.t('moderation.bulk.selected')} ${_selectedPosts.length}',
                        style: const TextStyle(
                          fontFeatures: [FontFeature.tabularFigures()],
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }
}
