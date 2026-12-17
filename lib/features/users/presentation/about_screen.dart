import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../../../core/utils/ai_conversation_link.dart';
import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/spring_pro_widgets.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/widgets/responsive.dart';
import '../data/feedback_api.dart';

class AboutScreen extends ConsumerWidget {
  const AboutScreen({super.key});

  Future<void> _openFeedbackSheet(BuildContext context) async {
    await showModalBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      showDragHandle: true,
      builder: (_) => const _InAppFeedbackSheet(),
    );
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final theme = Theme.of(context);
    final l10n = AppLocalizations.of(context);
    return Scaffold(
      appBar: AppBar(title: Text(l10n.t('about.title'))),
      body: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            maxWidth: AppBreakpoints.contentMaxWidth,
          ),
          child: ListView(
            padding: const EdgeInsets.all(16),
            children: [
              Container(
                padding: const EdgeInsets.all(20),
                decoration: BoxDecoration(
                  color: theme.colorScheme.surfaceContainerLow,
                  borderRadius: BorderRadius.circular(14),
                  border: Border.all(color: theme.dividerColor),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      children: [
                        Icon(
                          Icons.pets,
                          size: 28,
                          color: theme.colorScheme.onSurface,
                        ),
                        const SizedBox(width: 12),
                        Text(
                          'NekoTribe',
                          style: theme.textTheme.headlineSmall?.copyWith(
                            fontWeight: FontWeight.w700,
                            color: theme.colorScheme.onSurface,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 12),
                    Text(
                      l10n.t('about.description'),
                      style: theme.textTheme.bodyMedium,
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 16),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: [
                  Chip(label: Text(l10n.t('about.social_feed'))),
                  Chip(label: Text(l10n.t('about.groups'))),
                  Chip(label: Text(l10n.t('about.chat'))),
                  Chip(label: Text(l10n.t('about.safety'))),
                  Chip(label: Text(l10n.t('about.ai'))),
                ],
              ),
              const SizedBox(height: 24),
              Container(
                decoration: BoxDecoration(
                  color: theme.cardTheme.color,
                  borderRadius: BorderRadius.circular(14),
                  border: Border.all(color: theme.dividerColor),
                ),
                child: Column(
                  children: [
                    _ActionRow(
                      icon: Icons.feedback_outlined,
                      title: l10n.t('about.feedback'),
                      subtitle: l10n.t('about.feedback_subtitle'),
                      onTap: () => _openFeedbackSheet(context),
                    ),
                    Divider(height: 1, indent: 56, color: theme.dividerColor),
                    _ActionRow(
                      icon: Icons.explore_outlined,
                      title: l10n.t('about.explore_posts'),
                      subtitle: l10n.t('about.explore_posts_subtitle'),
                      onTap: () => context.push('/discover'),
                    ),
                    Divider(height: 1, indent: 56, color: theme.dividerColor),
                    _ActionRow(
                      icon: Icons.group_outlined,
                      title: l10n.t('about.groups'),
                      subtitle: l10n.t('about.groups_subtitle'),
                      onTap: () => context.go('/groups'),
                    ),
                    Divider(height: 1, indent: 56, color: theme.dividerColor),
                    _ActionRow(
                      icon: Icons.article_outlined,
                      title: l10n.t('about.terms'),
                      subtitle: l10n.t('about.terms_subtitle'),
                      onTap: () => context.push('/auth/terms'),
                    ),
                    Divider(height: 1, indent: 56, color: theme.dividerColor),
                    _ActionRow(
                      icon: Icons.question_answer_outlined,
                      title: l10n.t('about.ai_knowledge'),
                      subtitle: l10n.t('about.ai_knowledge_subtitle'),
                      onTap: () => openAiConversation(context, knowledge: true),
                    ),
                    Divider(height: 1, indent: 56, color: theme.dividerColor),
                    _ActionRow(
                      icon: Icons.edit_note_outlined,
                      title: l10n.t('about.ai_writing'),
                      subtitle: l10n.t('about.ai_writing_subtitle'),
                      onTap: () => openAiConversation(context),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _InAppFeedbackSheet extends ConsumerStatefulWidget {
  const _InAppFeedbackSheet();

  @override
  ConsumerState<_InAppFeedbackSheet> createState() =>
      _InAppFeedbackSheetState();
}

class _InAppFeedbackSheetState extends ConsumerState<_InAppFeedbackSheet> {
  final _subjectCtrl = TextEditingController();
  final _messageCtrl = TextEditingController();
  String _category = 'bug';
  bool _submitting = false;
  bool _loadingHistory = false;
  List<V2UserFeedbackRecord> _history = const [];

  @override
  void initState() {
    super.initState();
    _subjectCtrl.addListener(_onFieldChanged);
    _messageCtrl.addListener(_onFieldChanged);
    WidgetsBinding.instance.addPostFrameCallback((_) => _loadHistory());
  }

  void _onFieldChanged() {
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    _subjectCtrl.dispose();
    _messageCtrl.dispose();
    super.dispose();
  }

  bool get _canSubmit {
    final s = _subjectCtrl.text.trim();
    final m = _messageCtrl.text.trim();
    return !_submitting && s.isNotEmpty && m.runes.length >= 5;
  }

  Future<void> _loadHistory() async {
    if (!ref.read(authSessionProvider).isAuthenticated) return;
    setState(() => _loadingHistory = true);
    try {
      final items = await ref
          .read(userFeedbackApiProvider)
          .listMyFeedback(page: 1, pageSize: 10);
      if (mounted) {
        setState(() => _history = items);
      }
    } catch (_) {
      // Non-fatal; allow user to submit even if history fetch fails transiently.
    } finally {
      if (mounted) setState(() => _loadingHistory = false);
    }
  }

  Future<void> _submit() async {
    if (!_canSubmit) return;
    final l10n = AppLocalizations.of(context);
    setState(() => _submitting = true);
    try {
      final created = await ref
          .read(userFeedbackApiProvider)
          .createFeedback(
            category: _category,
            subject: _subjectCtrl.text.trim(),
            message: _messageCtrl.text.trim(),
            pagePath: '/about',
          );
      if (!mounted) return;
      _subjectCtrl.clear();
      _messageCtrl.clear();
      setState(() {
        _history = [created, ..._history];
      });
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('about.feedback_submitted'))),
      );
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(l10n.t('about.feedback_failed'))),
      );
    } finally {
      if (mounted) setState(() => _submitting = false);
    }
  }

  String _statusLabel(AppLocalizations l10n, String status) {
    switch (status) {
      case 'resolved':
        return l10n.t('about.feedback_status_resolved');
      case 'acknowledged':
        return l10n.t('about.feedback_status_acknowledged');
      default:
        return l10n.t('about.feedback_status_open');
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final l10n = AppLocalizations.of(context);
    final isAuthenticated = ref.watch(authSessionProvider).isAuthenticated;
    final bottomInset = MediaQuery.of(context).viewInsets.bottom;

    return Padding(
      padding: EdgeInsets.fromLTRB(20, 4, 20, 20 + bottomInset),
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              l10n.t('about.feedback'),
              style: theme.textTheme.titleLarge?.copyWith(
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 4),
            Text(
              l10n.t('about.feedback_subtitle'),
              style: theme.textTheme.bodySmall?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
            const SizedBox(height: 16),
            if (!isAuthenticated)
              Container(
                padding: const EdgeInsets.all(16),
                decoration: BoxDecoration(
                  borderRadius: BorderRadius.circular(12),
                  border: Border.all(color: theme.dividerColor),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(l10n.t('about.feedback_sign_in')),
                    const SizedBox(height: 12),
                    OutlinedButton(
                      onPressed: () {
                        Navigator.of(context).pop();
                        context.push('/auth/login');
                      },
                      child: Text(l10n.t('auth.login')),
                    ),
                  ],
                ),
              )
            else ...[
              SpringSegmentedControl<String>(
                value: _category,
                options: [
                  SpringSegmentOption(
                    value: 'bug',
                    label: l10n.t('about.feedback_cat_bug'),
                  ),
                  SpringSegmentOption(
                    value: 'feature',
                    label: l10n.t('about.feedback_cat_feature'),
                  ),
                  SpringSegmentOption(
                    value: 'ux',
                    label: l10n.t('about.feedback_cat_ux'),
                  ),
                  SpringSegmentOption(
                    value: 'other',
                    label: l10n.t('about.feedback_cat_other'),
                  ),
                ],
                onChanged: (v) => setState(() => _category = v),
              ),
              const SizedBox(height: 14),
              TextField(
                controller: _subjectCtrl,
                maxLength: 120,
                decoration: InputDecoration(
                  labelText: l10n.t('about.feedback_subject'),
                  hintText: l10n.t('about.feedback_subject_hint'),
                  border: const OutlineInputBorder(),
                ),
              ),
              const SizedBox(height: 10),
              TextField(
                controller: _messageCtrl,
                maxLength: 2000,
                maxLines: 4,
                minLines: 3,
                decoration: InputDecoration(
                  labelText: l10n.t('about.feedback_message'),
                  hintText: l10n.t('about.feedback_message_hint'),
                  border: const OutlineInputBorder(),
                ),
              ),
              const SizedBox(height: 12),
              FilledButton(
                onPressed: _canSubmit ? _submit : null,
                child: _submitting
                    ? const SizedBox(
                        width: 16,
                        height: 16,
                        child: CircularProgressIndicator(strokeWidth: 2),
                      )
                    : Text(l10n.t('about.feedback_submit')),
              ),
              const SizedBox(height: 20),
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  Text(
                    l10n.t('about.feedback_history'),
                    style: theme.textTheme.labelMedium?.copyWith(
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                  ),
                  Text(
                    '${_history.length}',
                    style: theme.textTheme.labelMedium?.copyWith(
                      fontFeatures: const [FontFeature.tabularFigures()],
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 8),
              if (_loadingHistory)
                const Padding(
                  padding: EdgeInsets.symmetric(vertical: 12),
                  child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
                )
              else if (_history.isEmpty)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 12),
                  child: Text(
                    l10n.t('about.feedback_empty'),
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                  ),
                )
              else
                Container(
                  decoration: BoxDecoration(
                    borderRadius: BorderRadius.circular(12),
                    border: Border.all(color: theme.dividerColor),
                  ),
                  child: Column(
                    children: [
                      for (var i = 0; i < _history.length; i++) ...[
                        if (i > 0) Divider(height: 1, color: theme.dividerColor),
                        Padding(
                          padding: const EdgeInsets.all(12),
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            children: [
                              Row(
                                children: [
                                  Expanded(
                                    child: Text(
                                      _history[i].subject,
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: theme.textTheme.bodyMedium?.copyWith(
                                        fontWeight: FontWeight.w600,
                                      ),
                                    ),
                                  ),
                                  const SizedBox(width: 8),
                                  Container(
                                    padding: const EdgeInsets.symmetric(
                                      horizontal: 6,
                                      vertical: 2,
                                    ),
                                    decoration: BoxDecoration(
                                      borderRadius: BorderRadius.circular(4),
                                      border: Border.all(
                                        color: theme.dividerColor,
                                      ),
                                    ),
                                    child: Text(
                                      _statusLabel(l10n, _history[i].status),
                                      style: theme.textTheme.labelSmall,
                                    ),
                                  ),
                                ],
                              ),
                              const SizedBox(height: 4),
                              Text(
                                _history[i].message,
                                maxLines: 2,
                                overflow: TextOverflow.ellipsis,
                                style: theme.textTheme.bodySmall?.copyWith(
                                  color: theme.colorScheme.onSurfaceVariant,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
            ],
          ],
        ),
      ),
    );
  }
}

class _ActionRow extends StatelessWidget {
  const _ActionRow({
    required this.icon,
    required this.title,
    required this.subtitle,
    required this.onTap,
  });

  final IconData icon;
  final String title;
  final String subtitle;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return InkWell(
      onTap: onTap,
      borderRadius: BorderRadius.circular(14),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 14),
        child: Row(
          children: [
            Icon(icon, color: theme.colorScheme.onSurfaceVariant),
            const SizedBox(width: 16),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    title,
                    style: theme.textTheme.titleSmall?.copyWith(
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    subtitle,
                    style: theme.textTheme.bodySmall?.copyWith(
                      color: theme.colorScheme.onSurfaceVariant,
                    ),
                  ),
                ],
              ),
            ),
            Icon(
              Icons.chevron_right,
              color: theme.colorScheme.onSurfaceVariant,
            ),
          ],
        ),
      ),
    );
  }
}
