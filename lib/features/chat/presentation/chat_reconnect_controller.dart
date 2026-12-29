import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../../shared/providers/providers.dart';
import 'chat_realtime_binding.dart';
import 'chat_typing.dart';

/// Keeps typing and reconnect callbacks on the same route and token generation.
class ChatReconnectController {
  ChatReconnectController({
    required WidgetRef ref,
    required ChatTypingScope scope,
    required int Function() scopeId,
    required int? Function() ownId,
    required void Function(Map<String, dynamic>) onEvent,
    required VoidCallback onReset,
    required VoidCallback onReload,
    required VoidCallback onChange,
    required ValueChanged<AppLifecycleState> onStateChange,
    VoidCallback? onResume,
  }) {
    binding = ChatRealtimeBinding(
      tokenStore: ref.read(tokenStoreProvider),
      channelId: scope == ChatTypingScope.channel ? scopeId() : null,
      onEvent: onEvent,
      onReset: onReset,
      onReload: onReload,
    );
    typing = ChatTyping(
      scope: scope,
      scopeId: scopeId,
      ownId: ownId,
      send: binding.sendTyping,
      onChange: onChange,
    );
    binding.bind(ref.read(realtimeServiceProvider));
    _lifecycle = AppLifecycleListener(
      onStateChange: onStateChange,
      onResume: onResume,
    );
    ref.listenManual(realtimeServiceProvider, (_, next) => binding.bind(next));
  }

  late final ChatRealtimeBinding binding;
  late final ChatTyping typing;
  late final AppLifecycleListener _lifecycle;

  void stopTyping() {
    typing.stop();
    typing.reset(notify: false);
  }

  void dispose({VoidCallback? beforeUnbind}) {
    _lifecycle.dispose();
    beforeUnbind?.call();
    binding.dispose();
  }
}
