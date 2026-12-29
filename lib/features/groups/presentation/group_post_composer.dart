part of 'group_detail_screen.dart';

mixin _GroupPostComposer on _GroupDetailController {
  @override
  Future<void> _composePost({
    ScopedPostDraft? cloud,
    BuildContext? host,
  }) async {
    final group = _group;
    final groupId = cloud?.draft.payload.groupId ?? group?.groupId;
    if (_expired ||
        _composing ||
        groupId == null ||
        (cloud == null && (_loading || group?.canWritePosts != true)) ||
        (cloud != null &&
            ((group != null && group.groupId != groupId) ||
                !cloud.scope.isCurrent(ref)))) {
      return;
    }
    setState(() => _composing = true);
    final api = ref.read(groupsApiProvider);
    final request = _request;
    bool current() =>
        mounted &&
        !_expired &&
        request == _request &&
        identical(ref.read(groupsApiProvider), api);
    final initial = cloud?.draft.payload;
    var draft = initial?.content ?? '';
    var markdown = initial?.markdown ?? '';
    var usingMarkdown = initial?.markdown != null;
    var textRevision = 0;
    var announcement = initial?.announcement ?? false;
    V2CreatePostPoll? poll = initial?.poll;
    final attachments = <String>[...?initial?.mediaUrls];
    var receipt = cloud?.draft;
    var draftWorking = false;
    var uploading = false;
    var dialogEnded = false;
    var restoreStarted = false;
    String? attachmentError;
    final canAnnounce =
        cloud != null || _canManageGroup(group?.membership.role);
    final l10n = AppLocalizations.of(context);
    final auth = ref.read(authSessionProvider);
    final tokens = ref.read(tokenStoreProvider);
    final local =
        cloud == null &&
            (auth.isAuthenticated || auth.loading) &&
            !tokens.isSessionChanging
        ? LocalPostDraftSession(
            storage: ref.read(localPostDraftStoreProvider),
            tokens: tokens,
            backend: ref.read(appConfigProvider).apiBaseUrl,
            groupId: groupId,
          )
        : null;
    void cacheText() => local?.update((
      text: usingMarkdown ? markdown : draft,
      markdown: usingMarkdown,
    ));
    try {
      final nav = Navigator.of(host ?? context, rootNavigator: true);
      final route = DialogRoute<bool>(
        context: host ?? context,
        themes: InheritedTheme.capture(from: host ?? context, to: nav.context),
        builder: (dialogContext) => StatefulBuilder(
          builder: (context, update) {
            if (local != null && !restoreStarted) {
              restoreStarted = true;
              unawaited(
                local.restore().then((saved) {
                  if (saved == null ||
                      dialogEnded ||
                      !dialogContext.mounted ||
                      !current() ||
                      !local.canRestore) {
                    return;
                  }
                  local.acceptRestored(saved);
                  update(() {
                    textRevision++;
                    usingMarkdown = saved.markdown;
                    if (saved.markdown) {
                      markdown = saved.text;
                    } else {
                      draft = saved.text;
                    }
                  });
                }),
              );
            }
            final bytes = utf8.encode(draft.trim()).length;
            final validContent = usingMarkdown
                ? isValidPostMarkdown(markdown)
                : bytes > 0 && bytes <= 4000;
            final locked =
                draftWorking || receipt?.status == PostDraftStatus.published;
            return AlertDialog(
              title: Text(l10n.t('group.new_post')),
              content: SingleChildScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    PostMarkdownToggle(
                      selected: usingMarkdown,
                      onChanged: locked
                          ? null
                          : (value) => update(() {
                              if (value && markdown.isEmpty) markdown = draft;
                              if (!value &&
                                  draft.isEmpty &&
                                  isValidPostMarkdown(markdown)) {
                                draft = postMarkdownExcerpt(markdown);
                              }
                              usingMarkdown = value;
                              cacheText();
                            }),
                    ),
                    if (usingMarkdown)
                      PostMarkdownField(
                        value: markdown,
                        onChanged: locked
                            ? null
                            : (value) => update(() {
                                markdown = value;
                                cacheText();
                              }),
                      )
                    else
                      TextFormField(
                        key: ValueKey(('group-compose-text', textRevision)),
                        initialValue: draft,
                        readOnly: locked,
                        onChanged: (value) => update(() {
                          draft = value;
                          cacheText();
                        }),
                        maxLines: 5,
                        minLines: 3,
                        decoration: InputDecoration(
                          hintText: l10n.t('group.compose_hint'),
                          errorText: bytes > 4000
                              ? l10n.t('group.compose_too_long')
                              : null,
                        ),
                      ),
                    if (canAnnounce)
                      CheckboxListTile(
                        contentPadding: EdgeInsets.zero,
                        title: Text(l10n.t('group.compose_announcement')),
                        value: announcement,
                        onChanged: locked
                            ? null
                            : (value) =>
                                  update(() => announcement = value ?? false),
                      ),
                    if (attachments.isNotEmpty)
                      Wrap(
                        spacing: 8,
                        runSpacing: 8,
                        children: [
                          for (
                            var index = 0;
                            index < attachments.length;
                            index++
                          )
                            InputChip(
                              key: ValueKey(attachments[index]),
                              avatar: AppMediaImage(
                                url: attachments[index],
                                width: 24,
                                height: 24,
                              ),
                              label: Text(
                                l10n
                                    .t('group.compose_image_number')
                                    .replaceFirst('{number}', '${index + 1}'),
                              ),
                              deleteButtonTooltipMessage: l10n.t(
                                'group.compose_remove_image',
                              ),
                              onDeleted: uploading || locked
                                  ? null
                                  : () => update(
                                      () => attachments.removeAt(index),
                                    ),
                            ),
                        ],
                      ),
                    OutlinedButton.icon(
                      icon: const Icon(Icons.image_outlined),
                      label: Text(
                        l10n.t(
                          uploading
                              ? 'group.compose_uploading'
                              : 'group.compose_add_image',
                        ),
                      ),
                      onPressed: uploading || locked
                          ? null
                          : () async {
                              if (!current()) return;
                              bool dialogCurrent() =>
                                  !dialogEnded &&
                                  dialogContext.mounted &&
                                  current();
                              update(() {
                                uploading = true;
                                attachmentError = null;
                              });
                              try {
                                final raw = await pickAndUploadGroupImage(
                                  ref: ref,
                                  isCurrent: dialogCurrent,
                                );
                                if (!dialogCurrent() || raw == null) return;
                                final url = raw.trim();
                                final uri = Uri.tryParse(url);
                                if (uri == null ||
                                    url.contains(',') ||
                                    !((url.startsWith('/') &&
                                            !url.startsWith('//')) ||
                                        ((uri.scheme == 'http' ||
                                                uri.scheme == 'https') &&
                                            uri.host.isNotEmpty))) {
                                  throw const FormatException(
                                    'Invalid group image URL',
                                  );
                                }
                                if (attachments.contains(url)) return;
                                if (utf8
                                        .encode([...attachments, url].join(','))
                                        .length >
                                    2000) {
                                  update(
                                    () => attachmentError =
                                        'group.compose_attachment_limit',
                                  );
                                } else {
                                  update(() => attachments.add(url));
                                }
                              } catch (_) {
                                if (dialogCurrent()) {
                                  update(
                                    () => attachmentError =
                                        'group.compose_attachment_failed',
                                  );
                                }
                              } finally {
                                if (dialogCurrent()) {
                                  update(() => uploading = false);
                                }
                              }
                            },
                    ),
                    if (attachmentError != null) Text(l10n.t(attachmentError!)),
                    PostPollComposer(
                      initial: initial?.poll,
                      enabled: !uploading && !locked,
                      onChanged: (value) => update(() => poll = value),
                    ),
                    if (local != null)
                      TextButton(
                        key: const Key('group-local-draft-discard'),
                        onPressed: locked
                            ? null
                            : () async {
                                final discard = await confirmDraftAction(
                                  context,
                                  'draft.discard_local',
                                  l10n.t('draft.confirm_discard_local'),
                                );
                                if (!discard ||
                                    !dialogContext.mounted ||
                                    dialogEnded ||
                                    !current()) {
                                  return;
                                }
                                update(() {
                                  draft = markdown = '';
                                  usingMarkdown = false;
                                  textRevision++;
                                });
                                final cleared = await local.discard();
                                if (!cleared &&
                                    dialogContext.mounted &&
                                    !dialogEnded &&
                                    current()) {
                                  update(
                                    () => attachmentError =
                                        'draft.discard_local_error',
                                  );
                                }
                              },
                        child: Text(l10n.t('draft.discard_local')),
                      ),
                    PostDraftActions(
                      initial: cloud,
                      enabled: !uploading,
                      readInput: () => V2PostDraftInput(
                        groupId: groupId,
                        content: usingMarkdown && isValidPostMarkdown(markdown)
                            ? initial?.markdown == markdown
                                  ? initial!.content
                                  : postMarkdownExcerpt(markdown)
                            : draft,
                        markdown: usingMarkdown ? markdown : null,
                        mediaUrls: List.of(attachments),
                        announcement: announcement,
                        poll: poll,
                      ),
                      onWorkingChanged: (value) {
                        if (!dialogEnded && dialogContext.mounted) {
                          update(() => draftWorking = value);
                        }
                      },
                      onChanged: (value) {
                        if (!dialogEnded && dialogContext.mounted) {
                          update(() => receipt = value);
                          if (local != null &&
                              value.status == PostDraftStatus.published) {
                            unawaited(local.clearPublished(local.snapshot));
                          }
                        }
                      },
                    ),
                  ],
                ),
              ),
              actions: [
                TextButton(
                  onPressed: draftWorking
                      ? null
                      : () => Navigator.pop(dialogContext),
                  child: Text(l10n.t('common.cancel')),
                ),
                if (receipt == null)
                  FilledButton(
                    onPressed:
                        uploading ||
                            draftWorking ||
                            !validContent ||
                            poll?.isValid == false
                        ? null
                        : () => Navigator.pop(dialogContext, true),
                    child: Text(l10n.t('common.post')),
                  ),
              ],
            );
          },
        ),
      );
      _composerRoute = route;
      final confirmed = await nav.push(route);
      dialogEnded = true;
      if (!current()) return;
      if (receipt?.status == PostDraftStatus.published) {
        if (widget.resumeDraft == null) await _load();
        return;
      }
      if (confirmed != true) return;
      if (poll?.isValid == false) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(l10n.t('poll.invalid_deadline'))),
        );
        return;
      }
      final publishedLocal = local?.snapshot;
      await api.createPost(
        groupId: groupId,
        content: usingMarkdown ? postMarkdownExcerpt(markdown) : draft.trim(),
        isAnnouncement: canAnnounce && announcement,
        mediaUrls: List.of(attachments),
        poll: poll,
        markdown: usingMarkdown ? markdown : null,
      );
      unawaited(local?.clearPublished(publishedLocal));
      if (!current()) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('group.compose_success'))));
      await _load();
    } catch (e) {
      if (!current()) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            e is FormatException
                ? l10n.t('group.compose_unconfirmed')
                : ErrorView.describe(context, e),
          ),
        ),
      );
    } finally {
      _composerRoute = null;
      if (mounted && !_expired) setState(() => _composing = false);
    }
  }
}
