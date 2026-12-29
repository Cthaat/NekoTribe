part of 'ai_writing_screen.dart';

class _HistoryDialog extends StatefulWidget {
  const _HistoryDialog({
    required this.api,
    required this.knowledge,
    this.knowledgeScope,
    this.groupId,
  });
  final AiWritingApi api;
  final bool knowledge;
  final AiKnowledgeScope? knowledgeScope;
  final int? groupId;
  @override
  State<_HistoryDialog> createState() => _HistoryDialogState();
}

class _HistoryDialogState extends State<_HistoryDialog> {
  final _items = <AiConversation>[];
  String? _next;
  bool _loading = false;
  bool _first = true;
  bool _failed = false;
  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    if (_loading) return;
    setState(() {
      _loading = true;
      _failed = false;
    });
    try {
      final cursor = _first ? null : _next;
      final page = await widget.api.listConversations(
        purpose: widget.knowledge ? 'knowledge' : 'writing',
        afterId: cursor,
        knowledgeScope: widget.knowledgeScope,
        groupId: widget.groupId,
      );
      if (!mounted) return;
      final next = validateAiConversationPage(
        page.items.map((item) => item.id),
        cursor,
        page.nextCursor,
      );
      setState(() {
        _items.addAll(
          page.items.where(
            (item) =>
                item.purpose == (widget.knowledge ? 'knowledge' : 'writing') &&
                (!widget.knowledge ||
                    (item.knowledgeScope == widget.knowledgeScope &&
                        item.groupId == widget.groupId)),
          ),
        );
        _next = next;
        _first = false;
      });
    } catch (error) {
      if (!mounted) return;
      if (widget.knowledgeScope == AiKnowledgeScope.group &&
          error is ApiException &&
          (error.isForbidden || error.isNotFound) &&
          ModalRoute.of(context)?.isCurrent == true) {
        Navigator.pop(context, (id: null, denied: true));
        return;
      }
      setState(() => _failed = true);
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    return AlertDialog(
      title: Text(l10n.t('ai.writing.history')),
      content: SizedBox(
        width: 500,
        height: MediaQuery.sizeOf(context).height * 0.5,
        child: Column(
          children: [
            Expanded(
              child: _items.isEmpty && !_loading && !_failed
                  ? Center(
                      child: Text(
                        l10n.t(
                          widget.knowledge
                              ? 'ai.knowledge.history_empty'
                              : 'ai.writing.history_empty',
                        ),
                      ),
                    )
                  : ListView.builder(
                      itemCount: _items.length,
                      itemBuilder: (context, index) {
                        final item = _items[index];
                        return ListTile(
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(AppRadius.md),
                          ),
                          title: Text(
                            item.title?.isNotEmpty == true
                                ? item.title!
                                : item.id,
                          ),
                          subtitle: Text(item.updatedAt),
                          onTap: () => Navigator.pop(context, (
                            id: item.id,
                            denied: false,
                          )),
                        );
                      },
                    ),
            ),
            if (_loading) const ListTileSkeleton(),
            if (_failed) Text(l10n.t('ai.writing.history_failed')),
            if (!_loading && (_failed || _next != null))
              TextButton(
                onPressed: _load,
                child: Text(
                  l10n.t(_failed ? 'common.retry' : 'ai.writing.more'),
                ),
              ),
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: Text(l10n.t('ai.writing.cancel')),
        ),
      ],
    );
  }
}
