import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:go_router/go_router.dart';

import '../../features/search/presentation/global_search_results.dart';
import '../i18n/app_localizations.dart';

typedef _Command = ({IconData icon, String label, String path, String? query});

class DesktopCommandPalette extends StatefulWidget {
  const DesktopCommandPalette({super.key});

  /// Register once for the lifetime of the shell, including when a nested
  /// navigator or a text field owns focus. The caller disposes the binding.
  static VoidCallback bind(BuildContext context) {
    var open = false;
    Future<void> show() async {
      open = true;
      try {
        final command = await showDialog<_Command>(
          context: context,
          builder: (_) => const DesktopCommandPalette(),
        );
        if (!context.mounted || command == null) return;
        if (command.query != null || command.path == '/meow') {
          unawaited(context.push(command.path, extra: command.query));
        } else {
          context.go(command.path);
        }
      } finally {
        open = false;
      }
    }

    KeyEventResult handle(KeyEvent event) {
      const keys = [
        SingleActivator(
          LogicalKeyboardKey.keyK,
          control: true,
          includeRepeats: false,
        ),
        SingleActivator(
          LogicalKeyboardKey.keyK,
          meta: true,
          includeRepeats: false,
        ),
      ];
      if (!keys.any((key) => key.accepts(event, HardwareKeyboard.instance))) {
        return KeyEventResult.ignored;
      }
      if (!open && context.mounted) unawaited(show());
      return KeyEventResult.handled;
    }

    FocusManager.instance.addEarlyKeyEventHandler(handle);
    return () => FocusManager.instance.removeEarlyKeyEventHandler(handle);
  }

  @override
  State<DesktopCommandPalette> createState() => _DesktopCommandPaletteState();
}

class _DesktopCommandPaletteState extends State<DesktopCommandPalette> {
  static const _routes = [
    (Icons.home_outlined, 'tab.home', '/feed'),
    (Icons.explore_outlined, 'tab.discover', '/discover'),
    (Icons.groups_outlined, 'group.title', '/groups'),
    (Icons.chat_bubble_outline_rounded, 'tab.messages', '/chat'),
    (Icons.edit_note_outlined, 'ai.writing.title', '/ai/writing'),
    (Icons.add_circle_outline_rounded, 'account.posts.publish', '/meow'),
  ];

  final _input = TextEditingController();
  final _scroll = ScrollController();
  static const _extent = 52.0;
  int _index = 0;

  @override
  void dispose() {
    _input.dispose();
    _scroll.dispose();
    super.dispose();
  }

  List<_Command> _commands(AppLocalizations l10n) {
    final query = _input.text.trim();
    return [
      if (query.isNotEmpty)
        (
          icon: Icons.search_rounded,
          label: '${l10n.t('common.search')} “$query”',
          path: globalSearchEnabled
              ? '/discover/results'
              : '/tweet/search/${Uri.encodeComponent(query)}',
          query: query,
        ),
      for (final (icon, key, path) in _routes)
        if (l10n.t(key).toLowerCase().contains(query.toLowerCase()))
          (icon: icon, label: l10n.t(key), path: path, query: null),
    ];
  }

  void _select(int index) {
    setState(() => _index = index);
    if (!_scroll.hasClients) return;
    final position = _scroll.position;
    final top = index * _extent;
    final end = top + _extent - position.viewportDimension;
    if (top < position.pixels) {
      _scroll.jumpTo(top);
    } else if (end > position.pixels) {
      _scroll.jumpTo(end);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final zh = l10n.locale.languageCode.startsWith('zh');
    final commands = _commands(l10n);
    void activate(int index) {
      if (ModalRoute.isCurrentOf(context) != true) return;
      final current = _commands(l10n);
      Navigator.of(context).pop(current[index < current.length ? index : 0]);
    }

    return Dialog(
      insetPadding: const EdgeInsets.all(20),
      clipBehavior: Clip.antiAlias,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 520),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Focus(
              canRequestFocus: false,
              onKeyEvent: (_, event) {
                if (event is KeyUpEvent ||
                    !_input.value.composing.isCollapsed) {
                  return KeyEventResult.ignored;
                }
                final key = event.logicalKey;
                if (key == LogicalKeyboardKey.arrowDown) {
                  _select((_index + 1) % commands.length);
                } else if (key == LogicalKeyboardKey.arrowUp) {
                  _select((_index - 1) % commands.length);
                } else if (key == LogicalKeyboardKey.escape) {
                  Navigator.of(context).pop();
                } else if (key == LogicalKeyboardKey.enter ||
                    key == LogicalKeyboardKey.numpadEnter) {
                  activate(_index);
                } else {
                  return KeyEventResult.ignored;
                }
                return KeyEventResult.handled;
              },
              child: TextField(
                autofocus: true,
                controller: _input,
                textInputAction: TextInputAction.search,
                onChanged: (_) => _select(0),
                onSubmitted: (_) => activate(_index),
                decoration: InputDecoration(
                  prefixIcon: const Icon(Icons.search_rounded),
                  hintText: zh ? '搜索或跳转到页面' : 'Search or jump to a page',
                  suffixIcon: IconButton(
                    tooltip: '${l10n.t('common.close')} (Esc)',
                    icon: const Icon(Icons.close_rounded),
                    onPressed: () => Navigator.of(context).pop(),
                  ),
                ),
              ),
            ),
            const Divider(height: 1),
            Flexible(
              child: ListView.builder(
                controller: _scroll,
                shrinkWrap: true,
                itemExtent: _extent,
                itemCount: commands.length,
                itemBuilder: (context, i) {
                  final command = commands[i];
                  return Semantics(
                    button: true,
                    selected: i == _index,
                    liveRegion: i == _index,
                    child: ListTile(
                      selected: i == _index,
                      selectedTileColor: Theme.of(
                        context,
                      ).colorScheme.primaryContainer,
                      leading: Icon(command.icon),
                      title: Text(
                        command.label,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                      ),
                      trailing: i == _index
                          ? const Icon(Icons.keyboard_return_rounded)
                          : null,
                      onTap: () => activate(i),
                    ),
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }
}
