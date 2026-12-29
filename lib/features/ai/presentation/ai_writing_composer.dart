part of 'ai_writing_screen.dart';

mixin _AiWritingComposer
    on _AiSessionController, _AiConversationHistory, _AiGenerationController {
  Widget _buildKnowledgeScopeOption(AiKnowledgeScope scope) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final selected = scope == _knowledgeScope;
    final radius = BorderRadius.circular(AppRadius.pill);
    final control = Semantics(
      button: true,
      selected: selected,
      child: Material(
        type: MaterialType.transparency,
        child: InkWell(
          borderRadius: radius,
          onTap: _busy
              ? null
              : () {
                  if (selected) return;
                  _setKnowledgeScope(scope);
                  if (scope == AiKnowledgeScope.group) {
                    unawaited(_chooseKnowledgeGroup());
                  }
                },
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 7),
            child: Text(
              l10n.t('ai.knowledge.scope.${scope.name}'),
              style: theme.textTheme.labelMedium?.copyWith(
                fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                color: selected
                    ? theme.colorScheme.onSurface
                    : theme.colorScheme.onSurfaceVariant,
              ),
            ),
          ),
        ),
      ),
    );
    if (!selected) return control;
    return LiquidGlassSurface(
      preset: LiquidGlassPreset.pillIndicator,
      borderRadius: radius,
      blurEnabled: false,
      child: control,
    );
  }

  Widget _buildComposerOptions({
    required bool showExplicitSkill,
    required bool canGenerate,
  }) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final social = SocialColors.of(context);

    String modeLabel(_WritingMode mode) =>
        l10n.t('ai.writing.mode.${mode.name}');

    return Wrap(
      spacing: AppGap.sm,
      runSpacing: AppGap.xs,
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [
        if (!widget.knowledge)
          ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 164),
            child: DecoratedBox(
              decoration: BoxDecoration(
                color: social.surfaceSubtle,
                borderRadius: BorderRadius.circular(AppRadius.pill),
              ),
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 12,
                  vertical: 6,
                ),
                child: Semantics(
                  label: l10n.t('ai.writing.mode_label'),
                  child: DropdownButton<_WritingMode>(
                    key: const Key('ai-writing-mode'),
                    value: _writingMode,
                    isDense: true,
                    isExpanded: false,
                    menuWidth: 224,
                    underline: const SizedBox.shrink(),
                    style: theme.textTheme.labelLarge?.copyWith(
                      color: theme.colorScheme.onSurface,
                      decoration: TextDecoration.none,
                    ),
                    selectedItemBuilder: (_) => [
                      for (final mode in _WritingMode.values)
                        if (mode == _writingMode)
                          ConstrainedBox(
                            constraints: const BoxConstraints(maxWidth: 116),
                            child: Text(
                              modeLabel(mode),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                            ),
                          )
                        else
                          const SizedBox.shrink(),
                    ],
                    items: [
                      for (final mode in _WritingMode.values)
                        DropdownMenuItem(
                          value: mode,
                          child: Text(modeLabel(mode)),
                        ),
                    ],
                    onChanged: _busy
                        ? null
                        : (mode) {
                            if (!_active || _busy || mode == null) return;
                            setState(() => _writingMode = mode);
                          },
                  ),
                ),
              ),
            ),
          ),
        if (showExplicitSkill)
          FilterChip(
            key: const Key('ai-writing-explicit-skill'),
            shape: const StadiumBorder(),
            side: BorderSide.none,
            backgroundColor: social.surfaceSubtle,
            selectedColor: social.primarySoft,
            showCheckmark: false,
            avatar: Icon(
              _explicitSkill ? Icons.check_box : Icons.check_box_outline_blank,
              size: 16,
            ),
            label: Text(
              l10n.t('ai.availability.select_explicitly'),
              overflow: TextOverflow.ellipsis,
            ),
            onSelected: !_busy && canGenerate
                ? (selected) => setState(() => _explicitSkill = selected)
                : null,
            selected: _explicitSkill,
          ),
      ],
    );
  }

  Widget _buildComposer({
    required AppLocalizations l10n,
    required ThemeData theme,
    required SocialColors social,
    required bool canGenerate,
    required AiSkillAvailability? skill,
  }) {
    final canRetry =
        !_savedReplyPending &&
        _messages.isNotEmpty &&
        _messages.last.role == 'user';
    return Align(
      alignment: Alignment.bottomCenter,
      child: measureGlassOverlay(
        SafeArea(
          top: false,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (_notice != null)
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 16),
                  child: Text(
                    _notice == 'quota'
                        ? aiQuotaNotice(l10n, _quotaRetry)
                        : l10n.t(_notice!),
                    style: TextStyle(
                      color:
                          _notice == 'ai.knowledge.insufficient' ||
                              _notice == 'ai.writing.stopped'
                          ? theme.colorScheme.onSurfaceVariant
                          : theme.colorScheme.error,
                    ),
                  ),
                ),
              if (_needsRefresh ||
                  (widget.knowledge && _conversation != null) ||
                  canRetry ||
                  _generation != null)
                Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 16,
                    vertical: 4,
                  ),
                  child: Wrap(
                    spacing: 8,
                    alignment: WrapAlignment.center,
                    children: [
                      if (_needsRefresh ||
                          (widget.knowledge && _conversation != null))
                        TextButton(
                          key: const Key('ai-writing-refresh'),
                          onPressed: _busy ? null : () => _reconcile(),
                          child: Text(
                            l10n.t(
                              widget.knowledge
                                  ? 'ai.knowledge.recheck_sources'
                                  : 'ai.writing.refresh',
                            ),
                          ),
                        ),
                      if (canRetry)
                        TextButton(
                          key: const Key('ai-writing-retry'),
                          onPressed: _busy || !canGenerate
                              ? null
                              : () => _reconcile(generate: true),
                          child: Text(l10n.t('ai.writing.retry')),
                        ),
                      if (_generation != null)
                        TextButton(
                          key: const Key('ai-writing-stop'),
                          onPressed: () => _generation?.cancel(),
                          child: Text(l10n.t('ai.writing.stop')),
                        ),
                    ],
                  ),
                ),
              if (_generation != null && _preview.isNotEmpty)
                ConstrainedBox(
                  constraints: const BoxConstraints(maxHeight: 160),
                  child: SingleChildScrollView(
                    padding: const EdgeInsets.symmetric(horizontal: 16),
                    child: Text(_preview),
                  ),
                ),
              Padding(
                padding: const EdgeInsets.fromLTRB(12, 6, 12, 12),
                child: LiquidGlassSurface(
                  preset: LiquidGlassPreset.floatingIsland,
                  borderRadius: BorderRadius.circular(AppRadius.canvas),
                  padding: const EdgeInsets.fromLTRB(14, 10, 10, 10),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      if (widget.knowledge) ...[
                        TextField(
                          key: const Key('ai-knowledge-search'),
                          controller: _search,
                          enabled: !_busy,
                          decoration: InputDecoration(
                            labelText: l10n.t('ai.knowledge.search_label'),
                            hintText: l10n.t('ai.knowledge.search_placeholder'),
                            helperText: l10n.t('ai.knowledge.search_hint'),
                            isDense: true,
                            contentPadding: const EdgeInsets.symmetric(
                              horizontal: 12,
                              vertical: 8,
                            ),
                            filled: true,
                            fillColor: social.surfaceSubtle,
                            border: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(14),
                              borderSide: BorderSide.none,
                            ),
                            enabledBorder: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(14),
                              borderSide: BorderSide.none,
                            ),
                            focusedBorder: OutlineInputBorder(
                              borderRadius: BorderRadius.circular(14),
                              borderSide: BorderSide.none,
                            ),
                          ),
                        ),
                        const SizedBox(height: 6),
                      ],
                      ValueListenableBuilder<TextEditingValue>(
                        valueListenable: _input,
                        builder: (context, input, _) {
                          final bytes = utf8
                              .encode(_outgoingContent(input.text, l10n))
                              .length;
                          final tooLong = bytes > _messageMaxBytes;
                          return Row(
                            crossAxisAlignment: CrossAxisAlignment.end,
                            children: [
                              Expanded(
                                child: TextField(
                                  key: const Key('ai-writing-input'),
                                  controller: _input,
                                  enabled: !_busy,
                                  minLines: 1,
                                  maxLines: 5,
                                  decoration: InputDecoration(
                                    filled: false,
                                    border: InputBorder.none,
                                    enabledBorder: InputBorder.none,
                                    focusedBorder: InputBorder.none,
                                    disabledBorder: InputBorder.none,
                                    hintText: l10n.t(
                                      widget.knowledge
                                          ? 'ai.knowledge.placeholder'
                                          : _writingMode == _WritingMode.draft
                                          ? 'ai.writing.placeholder'
                                          : 'ai.writing.source_placeholder',
                                    ),
                                    counterText:
                                        '$bytes / $_messageMaxBytes ${l10n.t('ai.writing.bytes')}',
                                    counterStyle: tooLong
                                        ? TextStyle(
                                            color: Theme.of(
                                              context,
                                            ).colorScheme.error,
                                          )
                                        : null,
                                  ),
                                ),
                              ),
                              const SizedBox(width: 8),
                              IconButton.filled(
                                key: const Key('ai-writing-send'),
                                onPressed:
                                    _busy ||
                                        _needsRefresh ||
                                        !_scopeReady ||
                                        !canGenerate ||
                                        input.text.trim().isEmpty ||
                                        tooLong
                                    ? null
                                    : _send,
                                tooltip: l10n.t('ai.writing.send'),
                                icon: _busy
                                    ? const SizedBox(
                                        width: 20,
                                        height: 20,
                                        child: CircularProgressIndicator(
                                          strokeWidth: 2,
                                        ),
                                      )
                                    : const Icon(Icons.send_rounded, size: 19),
                              ),
                            ],
                          );
                        },
                      ),
                      if (!widget.knowledge ||
                          (skill?.explicitSelection == true &&
                              skill?.enabled == true)) ...[
                        const SizedBox(height: AppGap.sm),
                        _buildComposerOptions(
                          showExplicitSkill:
                              skill?.explicitSelection == true &&
                              skill?.enabled == true,
                          canGenerate: canGenerate,
                        ),
                      ],
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
        (height) {
          if (_composerHeight != height) {
            setState(() => _composerHeight = height);
          }
        },
      ),
    );
  }
}
