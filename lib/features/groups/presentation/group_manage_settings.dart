part of 'group_manage_screen.dart';

extension _GroupSettings on _GroupManageScreenState {
  Future<void> _save() async {
    if (_group == null || _saving) return;
    _update(() => _saving = true);
    try {
      final next = await ref
          .read(groupsApiProvider)
          .updateGroup(
            groupId: _group!.groupId,
            name: _name.text.trim(),
            description: _description.text.trim(),
            avatarUrl: _avatarUrl ?? '',
            coverUrl: _coverUrl ?? '',
            privacy: _privacy,
            category: _category,
            tags: groupDraftTags(_tags.text),
            joinApproval: _joinApproval,
            postPermission: _postPermission,
          );
      if (!mounted) return;
      final l10n = AppLocalizations.of(context);
      _update(() {
        _group = next;
        _tags.text = next.tags.join(', ');
      });
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(l10n.t('group.updated'))));
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (mounted) _update(() => _saving = false);
    }
  }

  Future<void> _setNotifications(bool enabled) async {
    if (_group == null || _notificationSaving) return;
    _update(() => _notificationSaving = true);
    try {
      final next = await ref
          .read(groupsApiProvider)
          .setNotificationPreference(
            groupId: _group!.groupId,
            isEnabled: enabled,
          );
      if (!mounted) return;
      _update(() => _notificationPreference = next);
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (mounted) _update(() => _notificationSaving = false);
    }
  }

  Future<void> _pickGroupImage({required bool cover}) async {
    if (_uploadingAvatar || _uploadingCover) return;
    _update(() {
      if (cover) {
        _uploadingCover = true;
      } else {
        _uploadingAvatar = true;
      }
    });
    try {
      final url = await pickAndUploadGroupImage(
        ref: ref,
        altText: _name.text.trim(),
      );
      if (!mounted || url == null) return;
      _update(() {
        if (cover) {
          _coverUrl = url;
        } else {
          _avatarUrl = url;
        }
      });
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (mounted) {
        _update(() {
          if (cover) {
            _uploadingCover = false;
          } else {
            _uploadingAvatar = false;
          }
        });
      }
    }
  }

  Future<void> _deleteGroup() async {
    final group = _group;
    if (group == null || _deleting || _deleteConfirm.text != group.name) {
      return;
    }
    _update(() => _deleting = true);
    final permissionChanged = unreadSummaryEnabled
        ? ref.read(unreadSummaryProvider.notifier).capturePermissionChange()
        : null;
    try {
      await ref.read(groupsApiProvider).deleteGroup(group.groupId);
      permissionChanged?.call();
      if (!mounted) return;
      context.go('/groups');
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(
        context,
      ).showSnackBar(SnackBar(content: Text(ErrorView.describe(context, e))));
    } finally {
      if (mounted) _update(() => _deleting = false);
    }
  }

  List<Widget> _settings(AppLocalizations l10n, ThemeData theme) => [
    Row(
      crossAxisAlignment: CrossAxisAlignment.center,
      children: [
        AppAvatar(url: _avatarUrl, size: 72),
        const SizedBox(width: 12),
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(
                l10n.t('group.avatar'),
                style: theme.textTheme.titleSmall?.copyWith(
                  fontWeight: FontWeight.w700,
                ),
              ),
              const SizedBox(height: 4),
              Text(
                l10n.t('group.avatar_hint'),
                style: theme.textTheme.bodySmall?.copyWith(
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
            ],
          ),
        ),
        IconButton.filledTonal(
          key: const Key('group-manage-avatar-button'),
          tooltip: l10n.t('group.upload_avatar'),
          onPressed: _uploadingAvatar
              ? null
              : () => _pickGroupImage(cover: false),
          icon: _uploadingAvatar
              ? const SizedBox.square(
                  dimension: 18,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              : Icon(
                  Icons.photo_camera_outlined,
                  semanticLabel: l10n.t('group.upload_avatar'),
                ),
        ),
        if (_avatarUrl != null && _avatarUrl!.isNotEmpty)
          IconButton(
            key: const Key('group-manage-avatar-clear-button'),
            tooltip: l10n.t('common.cancel'),
            onPressed: _uploadingAvatar
                ? null
                : () => _update(() => _avatarUrl = ''),
            icon: const Icon(Icons.close),
          ),
      ],
    ),
    const SizedBox(height: 16),
    Row(
      children: [
        Expanded(
          child: Text(
            l10n.t('group.cover'),
            style: theme.textTheme.titleSmall?.copyWith(
              fontWeight: FontWeight.w700,
            ),
          ),
        ),
        IconButton.filledTonal(
          key: const Key('group-manage-cover-button'),
          tooltip: l10n.t('group.upload_cover'),
          onPressed: _uploadingCover
              ? null
              : () => _pickGroupImage(cover: true),
          icon: _uploadingCover
              ? const SizedBox.square(
                  dimension: 18,
                  child: CircularProgressIndicator(strokeWidth: 2),
                )
              : Icon(
                  Icons.image_outlined,
                  semanticLabel: l10n.t('group.upload_cover'),
                ),
        ),
        if (_coverUrl != null && _coverUrl!.isNotEmpty)
          IconButton(
            key: const Key('group-manage-cover-clear-button'),
            tooltip: l10n.t('common.cancel'),
            onPressed: _uploadingCover
                ? null
                : () => _update(() => _coverUrl = ''),
            icon: const Icon(Icons.close),
          ),
      ],
    ),
    const SizedBox(height: 8),
    SizedBox(
      height: 132,
      child: _coverUrl == null || _coverUrl!.isEmpty
          ? DecoratedBox(
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(14),
                color: theme.colorScheme.surfaceContainerHighest,
              ),
              child: Center(
                child: Text(
                  l10n.t('group.cover_hint'),
                  style: theme.textTheme.bodyMedium?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                ),
              ),
            )
          : AppMediaImage(
              url: _coverUrl!,
              height: 132,
              width: double.infinity,
              borderRadius: BorderRadius.circular(14),
            ),
    ),
    const SizedBox(height: 16),
    TextField(
      key: const Key('group-manage-name-field'),
      controller: _name,
      maxLength: 50,
      decoration: InputDecoration(labelText: l10n.t('group.name')),
    ),
    const SizedBox(height: 12),
    TextField(
      key: const Key('group-manage-description-field'),
      controller: _description,
      minLines: 3,
      maxLines: 6,
      maxLength: 500,
      decoration: InputDecoration(labelText: l10n.t('group.description')),
    ),
    const SizedBox(height: 12),
    DropdownButtonFormField<String>(
      isExpanded: true,
      key: const Key('group-manage-privacy-field'),
      initialValue: _privacy,
      decoration: InputDecoration(labelText: l10n.t('group.privacy')),
      items: groupPrivacyValues
          .map(
            (value) => DropdownMenuItem(
              value: value,
              child: Text(l10n.t('group.privacy.$value')),
            ),
          )
          .toList(),
      onChanged: (value) {
        if (value == null) return;
        _update(() => _privacy = value);
      },
    ),
    const SizedBox(height: 12),
    DropdownButtonFormField<String>(
      isExpanded: true,
      key: const Key('group-manage-category-field'),
      initialValue: _category,
      decoration: InputDecoration(labelText: l10n.t('group.category')),
      items: groupCategoryValues
          .map(
            (value) => DropdownMenuItem(
              value: value,
              child: Text(l10n.t('group.category.$value')),
            ),
          )
          .toList(),
      onChanged: (value) {
        if (value == null) return;
        _update(() => _category = value);
      },
    ),
    const SizedBox(height: 12),
    TextField(
      key: const Key('group-manage-tags-field'),
      controller: _tags,
      maxLength: 160,
      decoration: InputDecoration(
        labelText: l10n.t('group.tags'),
        hintText: l10n.t('group.tags_hint'),
      ),
    ),
    const SizedBox(height: 8),
    SwitchListTile(
      key: const Key('group-manage-join-approval-switch'),
      contentPadding: EdgeInsets.zero,
      title: Text(l10n.t('group.join_approval')),
      subtitle: Text(l10n.t('group.join_approval_hint')),
      value: _joinApproval,
      onChanged: (value) => _update(() => _joinApproval = value),
    ),
    const SizedBox(height: 8),
    DropdownButtonFormField<String>(
      isExpanded: true,
      key: const Key('group-manage-post-permission-field'),
      initialValue: _postPermission,
      decoration: InputDecoration(labelText: l10n.t('group.post_permission')),
      items: groupPostPermissionValues
          .map(
            (value) => DropdownMenuItem(
              value: value,
              child: Text(l10n.t('group.post_permission.$value')),
            ),
          )
          .toList(),
      onChanged: (value) {
        if (value == null) return;
        _update(() => _postPermission = value);
      },
    ),
    if (_notificationPreference != null) ...[
      const SizedBox(height: 12),
      SwitchListTile(
        contentPadding: EdgeInsets.zero,
        title: Text(l10n.t('group.notifications')),
        subtitle: Text(l10n.t('group.notifications_hint')),
        value: _notificationPreference!.isEnabled,
        onChanged: _notificationSaving
            ? null
            : (value) => _setNotifications(value),
      ),
    ],
  ];
  List<Widget> _ownerSettings(AppLocalizations l10n, ThemeData theme) => [
    Text(
      l10n.t('group.danger_title'),
      style: theme.textTheme.titleSmall?.copyWith(
        color: theme.colorScheme.error,
        fontWeight: FontWeight.w700,
      ),
    ),
    const SizedBox(height: 8),
    TextField(
      key: const Key('group-manage-delete-confirm-field'),
      controller: _deleteConfirm,
      decoration: InputDecoration(
        labelText: l10n.t('group.delete_confirm'),
        hintText: _group?.name ?? '',
      ),
      onChanged: (_) => _update(() {}),
    ),
    const SizedBox(height: 8),
    FilledButton.icon(
      key: const Key('group-manage-delete-button'),
      style: FilledButton.styleFrom(
        backgroundColor: theme.colorScheme.error,
        foregroundColor: theme.colorScheme.onError,
      ),
      onPressed:
          _deleting || _group == null || _deleteConfirm.text != _group!.name
          ? null
          : _deleteGroup,
      icon: _deleting
          ? const SizedBox(
              height: 16,
              width: 16,
              child: CircularProgressIndicator(strokeWidth: 2),
            )
          : const Icon(Icons.delete_outline),
      label: Text(l10n.t('group.delete')),
    ),
    const SizedBox(height: 24),
  ];
}
