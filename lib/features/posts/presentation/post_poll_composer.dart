// 帖子投票编排器组件：嵌入发帖与圈子发帖编辑器中，管理投票开关、2–6 个选项增删、
// 多选切换及截止日期时间选择，并将当前草稿实时封装为不可变 `V2CreatePostPoll?` 回调给父组件。

import 'package:flutter/material.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/theme/tokens.dart';
import '../domain/post_poll.dart';

/// 发帖表单内的投票配置子组件；传入 `initial` 时自动展开并回填既有草稿投票数据。
class PostPollComposer extends StatefulWidget {
  const PostPollComposer({
    super.key,
    required this.onChanged,
    this.enabled = true,
    this.initial,
  });

  /// 投票开关或任意选项/配置变更时回调；关闭投票时传递 `null`。
  final ValueChanged<V2CreatePostPoll?> onChanged;
  final bool enabled;
  final V2CreatePostPoll? initial;

  @override
  State<PostPollComposer> createState() => _PostPollComposerState();
}

class _PostPollComposerState extends State<PostPollComposer> {
  late bool _attached = widget.initial != null;
  late bool _multiple = widget.initial?.multiple ?? false;
  late DateTime? _closesAt = widget.initial?.closesAt.toLocal();
  late final List<String> _options = [...?widget.initial?.options];

  @override
  void initState() {
    super.initState();
    // 未提供初始投票时预置 2 个空白选项，满足最小选项数要求。
    if (widget.initial == null) _options.addAll(['', '']);
  }

  /// 生成当前本地状态对应的不可变投票草稿快照。
  V2CreatePostPoll _draft() => V2CreatePostPoll(
    options: List.unmodifiable(_options),
    multiple: _multiple,
    closesAt: _closesAt!,
  );

  /// 统一的状态更新入口：刷新本地 UI 并同步向父编辑器派发最新投票草稿或 `null`。
  void _change(VoidCallback update) {
    setState(update);
    widget.onChanged(_attached ? _draft() : null);
  }

  /// 依次弹出日期与时间选择器以设置投票截止时刻，异步返回前校验挂载与启用/附加态未变化。
  Future<void> _pickDeadline() async {
    final now = DateTime.now();
    final initial = _closesAt!.isAfter(now) ? _closesAt! : now;
    final date = await showDatePicker(
      context: context,
      firstDate: now,
      initialDate: initial,
      lastDate: DateTime(9999, 12, 31),
    );
    if (!mounted || !widget.enabled || !_attached || date == null) return;
    final time = await showTimePicker(
      context: context,
      initialTime: TimeOfDay.fromDateTime(initial),
    );
    if (!mounted || !widget.enabled || !_attached || time == null) return;
    _change(() {
      _closesAt = DateTime(
        date.year,
        date.month,
        date.day,
        time.hour,
        time.minute,
      );
    });
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final materials = MaterialLocalizations.of(context);
    final social = SocialColors.of(context);
    final draft = _attached ? _draft() : null;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Align(
          alignment: AlignmentDirectional.centerStart,
          child: FilterChip(
            key: const Key('post-poll-attach'),
            shape: const StadiumBorder(),
            side: BorderSide.none,
            backgroundColor: social.surfaceSubtle,
            selectedColor: social.primarySoft,
            label: Text(l10n.t('poll.attach')),
            selected: _attached,
            onSelected: !widget.enabled
                ? null
                : (value) => _change(() {
                    _attached = value;
                    // 首次打开投票开关时默认设置 24 小时后（精确到分钟）为截止时间。
                    _closesAt ??= DateTime.now()
                        .add(const Duration(days: 1))
                        .copyWith(second: 0, millisecond: 0, microsecond: 0);
                  }),
          ),
        ),
        if (draft != null) ...[
          for (var index = 0; index < _options.length; index++)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: TextFormField(
                key: ValueKey('post-poll-option-${index + 1}'),
                enabled: widget.enabled,
                initialValue: _options[index],
                decoration: InputDecoration(
                  labelText: l10n
                      .t('poll.option')
                      .replaceFirst('{number}', '${index + 1}'),
                ),
                onChanged: (value) => _change(() => _options[index] = value),
              ),
            ),
          if (!draft.hasValidOptions) Text(l10n.t('poll.invalid_options')),
          Wrap(
            spacing: 8,
            children: [
              TextButton(
                onPressed:
                    widget.enabled &&
                        _options.length < V2CreatePostPoll.maxOptions
                    ? () => _change(() => _options.add(''))
                    : null,
                child: Text(l10n.t('poll.add_option')),
              ),
              if (_options.length > V2CreatePostPoll.minOptions)
                TextButton(
                  onPressed: widget.enabled
                      ? () => _change(_options.removeLast)
                      : null,
                  child: Text(l10n.t('poll.remove_last_option')),
                ),
            ],
          ),
          CheckboxListTile(
            key: const Key('post-poll-multiple'),
            title: Text(l10n.t('poll.multiple')),
            contentPadding: EdgeInsets.zero,
            value: _multiple,
            onChanged: !widget.enabled
                ? null
                : (value) => _change(() => _multiple = value ?? false),
          ),
          OutlinedButton.icon(
            onPressed: widget.enabled ? _pickDeadline : null,
            icon: const Icon(Icons.schedule),
            label: Text(
              l10n
                  .t('poll.closes_at')
                  .replaceFirst(
                    '{date}',
                    '${materials.formatShortDate(draft.closesAt)} '
                        '${TimeOfDay.fromDateTime(draft.closesAt).format(context)}',
                  ),
            ),
          ),
          if (!draft.closesAt.isAfter(DateTime.now()))
            Text(l10n.t('poll.invalid_deadline')),
        ],
      ],
    );
  }
}
