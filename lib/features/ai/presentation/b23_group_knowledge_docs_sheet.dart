import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/providers/providers.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_overlays.dart';
import '../../../shared/widgets/ui/surface_card.dart';
import '../data/b23_ai_reading_api.dart';

Future<void> showB23GroupKnowledgeDocsSheet({
  required BuildContext context,
  required int groupId,
}) {
  return showLiquidGlassBottomSheet<void>(
    context: context,
    builder: (_) => B23GroupKnowledgeDocsSheet(groupId: groupId),
  );
}

class B23GroupKnowledgeDocsSheet extends ConsumerStatefulWidget {
  const B23GroupKnowledgeDocsSheet({super.key, required this.groupId});

  final int groupId;

  @override
  ConsumerState<B23GroupKnowledgeDocsSheet> createState() =>
      _B23GroupKnowledgeDocsSheetState();
}

class _B23GroupKnowledgeDocsSheetState
    extends ConsumerState<B23GroupKnowledgeDocsSheet> {
  final _titleController = TextEditingController();
  final _contentController = TextEditingController();

  List<B23KnowledgeDocMetadata> _docs = const [];
  int? _nextBeforeId;
  bool _hasNext = false;
  bool _loading = true;
  bool _loadingMore = false;
  bool _saving = false;
  bool _unavailable = false;
  bool _conflict = false;
  bool _creating = false;
  String? _errorText;
  B23KnowledgeDocDetail? _selected;
  int _requestId = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _titleController.dispose();
    _contentController.dispose();
    super.dispose();
  }

  Future<void> _load({bool loadMore = false}) async {
    final req = ++_requestId;
    setState(() {
      _errorText = null;
      _unavailable = false;
      if (loadMore) {
        _loadingMore = true;
      } else {
        _loading = true;
      }
    });
    try {
      final res = await ref
          .read(b23AiReadingApiProvider)
          .listKnowledgeDocs(
            groupId: widget.groupId,
            beforeId: loadMore ? _nextBeforeId : null,
          );
      if (!mounted || req != _requestId) return;
      setState(() {
        _docs = loadMore ? [..._docs, ...res.items] : res.items;
        _nextBeforeId = res.nextBeforeId;
        _hasNext = res.hasNext;
      });
    } catch (e) {
      if (!mounted || req != _requestId) return;
      final l10n = AppLocalizations.of(context);
      setState(() {
        if (B23AiReadingApi.isUnavailableError(e)) {
          _unavailable = true;
          _errorText = l10n.t('b23.common.unavailable');
        } else {
          _errorText = l10n.t('b23.knowledge.load_failed');
        }
      });
    } finally {
      if (mounted && req == _requestId) {
        setState(() {
          _loading = false;
          _loadingMore = false;
        });
      }
    }
  }

  Future<void> _openDoc(int docId) async {
    final l10n = AppLocalizations.of(context);
    setState(() => _conflict = false);
    try {
      final detail = await ref
          .read(b23AiReadingApiProvider)
          .getKnowledgeDoc(groupId: widget.groupId, docId: docId);
      if (!mounted) return;
      setState(() {
        _creating = false;
        _selected = detail;
        _titleController.text = detail.title;
        _contentController.text = detail.content;
      });
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        liquidGlassSnackBar(
          context,
          B23AiReadingApi.isUnavailableError(e)
              ? l10n.t('b23.common.unavailable')
              : l10n.t('b23.knowledge.load_failed'),
        ),
      );
    }
  }

  void _startCreate() {
    setState(() {
      _selected = null;
      _creating = true;
      _conflict = false;
      _titleController.clear();
      _contentController.clear();
    });
  }

  Future<void> _save() async {
    if (_saving) return;
    final l10n = AppLocalizations.of(context);
    final api = ref.read(b23AiReadingApiProvider);
    setState(() {
      _saving = true;
      _conflict = false;
    });
    try {
      if (_creating || _selected == null) {
        final created = await api.createKnowledgeDoc(
          groupId: widget.groupId,
          title: _titleController.text,
          content: _contentController.text,
        );
        if (!mounted) return;
        setState(() {
          _creating = false;
          _selected = created;
          _docs = [created, ..._docs.where((d) => d.docId != created.docId)];
        });
        return;
      }
      final updated = await api.updateKnowledgeDoc(
        groupId: widget.groupId,
        docId: _selected!.docId,
        revision: _selected!.revision,
        title: _titleController.text,
        content: _contentController.text,
      );
      if (!mounted) return;
      setState(() {
        _selected = updated;
        _docs = _docs
            .map((d) => d.docId == updated.docId ? updated : d)
            .toList(growable: false);
      });
    } catch (e) {
      if (!mounted) return;
      if (B23AiReadingApi.isConflictError(e)) {
        setState(() => _conflict = true);
      } else {
        ScaffoldMessenger.of(context).showSnackBar(
          liquidGlassSnackBar(
            context,
            B23AiReadingApi.isUnavailableError(e)
                ? l10n.t('b23.common.unavailable')
                : l10n.t('b23.knowledge.save_failed'),
          ),
        );
      }
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  Future<void> _deleteSelected() async {
    final target = _selected;
    if (target == null || _saving) return;
    final l10n = AppLocalizations.of(context);
    setState(() {
      _saving = true;
      _conflict = false;
    });
    try {
      await ref
          .read(b23AiReadingApiProvider)
          .deleteKnowledgeDoc(
            groupId: widget.groupId,
            docId: target.docId,
            revision: target.revision,
          );
      if (!mounted) return;
      setState(() {
        _docs = _docs.where((d) => d.docId != target.docId).toList(growable: false);
        _selected = null;
        _titleController.clear();
        _contentController.clear();
      });
    } catch (e) {
      if (!mounted) return;
      if (B23AiReadingApi.isConflictError(e)) {
        setState(() => _conflict = true);
      } else {
        ScaffoldMessenger.of(context).showSnackBar(
          liquidGlassSnackBar(context, l10n.t('b23.knowledge.delete_failed')),
        );
      }
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final height = math.min(600.0, MediaQuery.sizeOf(context).height * 0.8);

    return SizedBox(
      height: height,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Icon(Icons.menu_book_outlined, color: scheme.primary),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    l10n.t('b23.knowledge.title'),
                    style: theme.textTheme.titleMedium?.copyWith(
                      fontWeight: FontWeight.w700,
                    ),
                  ),
                ),
                TextButton.icon(
                  key: const Key('b23-knowledge-new'),
                  onPressed: _unavailable ? null : _startCreate,
                  icon: const Icon(Icons.add),
                  label: Text(l10n.t('b23.knowledge.new_doc')),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Expanded(
              child: _loading && _docs.isEmpty
                  ? const Center(child: CircularProgressIndicator())
                  : _errorText != null
                  ? Center(
                      child: Text(
                        _errorText!,
                        key: const Key('b23-knowledge-error'),
                        textAlign: TextAlign.center,
                        style: theme.textTheme.bodyMedium?.copyWith(
                          color: _unavailable
                              ? scheme.onSurfaceVariant
                              : scheme.error,
                        ),
                      ),
                    )
                  : ListView(
                      children: [
                        if (_docs.isEmpty && !_creating)
                          Padding(
                            padding: const EdgeInsets.symmetric(vertical: 16),
                            child: Center(
                              child: Text(l10n.t('b23.knowledge.empty')),
                            ),
                          )
                        else
                          for (final doc in _docs)
                            Padding(
                              padding: const EdgeInsets.only(bottom: 8),
                              child: SurfaceCard(
                                radius: AppRadius.card,
                                padding: EdgeInsets.zero,
                                child: ListTile(
                                  title: Text(doc.title),
                                  subtitle: Text('rev ${doc.revision}'),
                                  selected: _selected?.docId == doc.docId,
                                  onTap: () => unawaited(_openDoc(doc.docId)),
                                ),
                              ),
                            ),
                        if (_hasNext)
                          Center(
                            child: TextButton(
                              onPressed: _loadingMore
                                  ? null
                                  : () => unawaited(_load(loadMore: true)),
                              child: Text(l10n.t('b23.knowledge.load_more')),
                            ),
                          ),
                        if (_creating || _selected != null) ...[
                          const SizedBox(height: 12),
                          if (_conflict)
                            Container(
                              key: const Key('b23-knowledge-conflict'),
                              padding: const EdgeInsets.all(10),
                              margin: const EdgeInsets.only(bottom: 8),
                              decoration: BoxDecoration(
                                color: scheme.errorContainer,
                                borderRadius: BorderRadius.circular(12),
                              ),
                              child: Row(
                                children: [
                                  Expanded(
                                    child: Text(l10n.t('b23.knowledge.conflict')),
                                  ),
                                  if (_selected != null)
                                    TextButton(
                                      onPressed: () =>
                                          unawaited(_openDoc(_selected!.docId)),
                                      child: Text(l10n.t('b23.knowledge.reload')),
                                    ),
                                ],
                              ),
                            ),
                          TextField(
                            key: const Key('b23-knowledge-title-input'),
                            controller: _titleController,
                            decoration: InputDecoration(
                              labelText: l10n.t('b23.knowledge.title_label'),
                              border: const OutlineInputBorder(),
                            ),
                          ),
                          const SizedBox(height: 8),
                          TextField(
                            key: const Key('b23-knowledge-content-input'),
                            controller: _contentController,
                            minLines: 3,
                            maxLines: 6,
                            decoration: InputDecoration(
                              labelText: l10n.t('b23.knowledge.content_label'),
                              border: const OutlineInputBorder(),
                            ),
                          ),
                          const SizedBox(height: 8),
                          Row(
                            mainAxisAlignment: MainAxisAlignment.end,
                            children: [
                              if (_selected != null)
                                TextButton(
                                  key: const Key('b23-knowledge-delete'),
                                  onPressed: _saving ? null : _deleteSelected,
                                  child: Text(l10n.t('common.delete')),
                                ),
                              const SizedBox(width: 8),
                              FilledButton(
                                key: const Key('b23-knowledge-save'),
                                onPressed: _saving ? null : _save,
                                child: Text(l10n.t('common.save')),
                              ),
                            ],
                          ),
                        ],
                      ],
                    ),
            ),
          ],
        ),
      ),
    );
  }
}
