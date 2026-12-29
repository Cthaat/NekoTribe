part of 'moderation_screen.dart';

class _SettingsTab extends ConsumerStatefulWidget {
  const _SettingsTab();

  @override
  ConsumerState<_SettingsTab> createState() => _SettingsTabState();
}

class _SettingsTabState extends _SettingsController {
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
    if (_loading) return const LoadingView();
    if (_error != null) return ErrorView(error: _error!, onRetry: _load);
    if (_items.isEmpty) {
      return EmptyView(message: l10n.t('moderation.settings.empty'));
    }
    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(
              color: theme.colorScheme.primary.withValues(alpha: 0.06),
              borderRadius: BorderRadius.circular(14),
              border: Border.all(
                color: theme.colorScheme.primary.withValues(alpha: 0.2),
              ),
            ),
            child: Row(
              children: [
                Icon(Icons.settings_outlined, color: theme.colorScheme.primary),
                const SizedBox(width: 10),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        l10n.t('moderation.settings.title'),
                        style: theme.textTheme.titleSmall?.copyWith(
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                      const SizedBox(height: 2),
                      Text(
                        l10n.t('moderation.settings.description'),
                        style: theme.textTheme.bodySmall,
                      ),
                    ],
                  ),
                ),
              ],
            ),
          ),
          const SizedBox(height: 16),
          ..._items.map(
            (item) => Padding(
              key: ValueKey((item.key, _fieldVersion)),
              padding: const EdgeInsets.only(bottom: 12),
              child: Container(
                padding: const EdgeInsets.all(14),
                decoration: BoxDecoration(
                  color: theme.cardTheme.color,
                  borderRadius: BorderRadius.circular(14),
                  border: Border.all(color: theme.dividerColor),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Text(
                      _settingText(l10n, item, 'label'),
                      style: theme.textTheme.titleSmall?.copyWith(
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      _settingText(l10n, item, 'description'),
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: theme.colorScheme.onSurfaceVariant,
                      ),
                    ),
                    const SizedBox(height: 12),
                    if (item.valueType == 'boolean')
                      SwitchListTile(
                        key: Key('moderation-setting-${item.key}'),
                        contentPadding: EdgeInsets.zero,
                        title: Text(
                          item.key,
                          style: const TextStyle(fontFamily: 'monospace'),
                        ),
                        value: _boolValue(item.value),
                        onChanged: _saving
                            ? null
                            : (value) =>
                                  _setValue(item, value ? 'true' : 'false'),
                      )
                    else
                      TextFormField(
                        key: Key('moderation-setting-${item.key}'),
                        initialValue: item.value,
                        enabled: !_saving,
                        keyboardType: item.valueType == 'number'
                            ? TextInputType.number
                            : TextInputType.text,
                        decoration: InputDecoration(labelText: item.key),
                        onChanged: (value) => _setValue(item, value.trim()),
                      ),
                  ],
                ),
              ),
            ),
          ),
          const SizedBox(height: 8),
          SizedBox(
            width: double.infinity,
            child: FilledButton.icon(
              key: const Key('moderation-settings-save'),
              onPressed: _saving ? null : _save,
              icon: _saving
                  ? const SizedBox.square(
                      dimension: 16,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(Icons.save_outlined),
              label: Text(
                _saving ? l10n.t('common.loading') : l10n.t('common.save'),
              ),
            ),
          ),
        ],
      ),
    );
  }
}
