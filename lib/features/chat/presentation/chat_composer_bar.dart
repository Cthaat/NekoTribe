import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/entrance.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/glass/liquid_glass_surface.dart';
import '../../../shared/widgets/glass/liquid_glass_tokens.dart';

class ChatComposerBar extends StatelessWidget {
  const ChatComposerBar({
    super.key,
    required this.controller,
    required this.sending,
    required this.pickingAttachment,
    required this.hasAttachments,
    required this.onInput,
    required this.onSend,
    required this.onHeight,
    required this.tools,
    required this.header,
    required this.direct,
    this.typingLabel,
  });

  final TextEditingController controller;
  final bool sending;
  final bool pickingAttachment;
  final bool hasAttachments;
  final ValueChanged<bool> onInput;
  final VoidCallback onSend;
  final ValueChanged<double> onHeight;
  final List<Widget> header;
  final List<Widget> tools;
  final bool direct;
  final String? typingLabel;

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final busy = sending || pickingAttachment;
    final inset = direct ? 10.0 : 8.0;
    final prefix = direct ? 'dm' : 'chat-channel';
    return Align(
      alignment: Alignment.bottomCenter,
      child: measureGlassOverlay(
        SafeArea(
          top: false,
          child: LiquidGlassSurface(
            preset: LiquidGlassPreset.floatingIsland,
            borderRadius: BorderRadius.circular(AppRadius.canvas),
            margin: EdgeInsets.fromLTRB(inset, 8, inset, 10),
            padding: const EdgeInsets.all(8),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: direct
                  ? CrossAxisAlignment.stretch
                  : CrossAxisAlignment.center,
              children: [
                if (typingLabel != null)
                  Align(
                    alignment: AlignmentDirectional.centerStart,
                    child: Padding(
                      padding: const EdgeInsets.only(left: 10, bottom: 6),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          _TypingDots(color: scheme.primary),
                          const SizedBox(width: 6),
                          Text(
                            typingLabel!,
                            style: theme.textTheme.bodySmall?.copyWith(
                              color: scheme.onSurfaceVariant,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                ...header,
                Row(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: [
                    ...tools,
                    Expanded(
                      child: Container(
                        decoration: BoxDecoration(
                          color: SocialColors.of(context).surfaceSubtle,
                          borderRadius: BorderRadius.circular(AppRadius.tile),
                        ),
                        padding: const EdgeInsets.symmetric(horizontal: 14),
                        child: TextField(
                          key: Key('$prefix-composer-field'),
                          controller: controller,
                          maxLines: 5,
                          minLines: 1,
                          textInputAction: direct ? TextInputAction.send : null,
                          onChanged: (text) => onInput(text.trim().isNotEmpty),
                          onSubmitted: (_) => onSend(),
                          decoration: InputDecoration(
                            hintText: l10n.t('chat.message_hint'),
                            border: InputBorder.none,
                            enabledBorder: InputBorder.none,
                            focusedBorder: InputBorder.none,
                            isDense: true,
                            filled: false,
                            contentPadding: const EdgeInsets.symmetric(
                              vertical: 10,
                            ),
                          ),
                        ),
                      ),
                    ),
                    const SizedBox(width: 6),
                    ValueListenableBuilder<TextEditingValue>(
                      valueListenable: controller,
                      builder: (context, value, _) {
                        final hasContent =
                            value.text.trim().isNotEmpty || hasAttachments;
                        return AnimatedScale(
                          scale: hasContent ? 1.0 : 0.92,
                          duration: AppMotion.resolve(
                            context,
                            const Duration(milliseconds: 480),
                          ),
                          curve: const LiquidSnapCurve(),
                          child: IconButton.filled(
                            key: Key('$prefix-send-button'),
                            tooltip: l10n.t(
                              direct ? 'chat.dm.send' : 'chat.send',
                            ),
                            style: IconButton.styleFrom(
                              disabledBackgroundColor:
                                  scheme.surfaceContainerHigh,
                              disabledForegroundColor: scheme.onSurfaceVariant,
                            ),
                            icon: sending
                                ? SizedBox.square(
                                    dimension: 18,
                                    child: CircularProgressIndicator(
                                      strokeWidth: 2,
                                      color: scheme.onSurfaceVariant,
                                    ),
                                  )
                                : const Icon(Icons.send_rounded, size: 19),
                            onPressed: busy || !hasContent ? null : onSend,
                          ),
                        );
                      },
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
        onHeight,
      ),
    );
  }
}

class _TypingDots extends StatefulWidget {
  const _TypingDots({required this.color});

  final Color color;

  @override
  State<_TypingDots> createState() => _TypingDotsState();
}

class _TypingDotsState extends State<_TypingDots>
    with TickerProviderStateMixin {
  AnimationController? _controller;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final active =
        TickerMode.valuesOf(context).enabled && !AppMotion.reduced(context);
    if (active) {
      _controller ??= AnimationController(
        vsync: this,
        duration: const Duration(milliseconds: 1100),
      )..repeat();
    } else {
      _controller?.dispose();
      _controller = null;
    }
  }

  @override
  void dispose() {
    _controller?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final controller = _controller;
    if (controller == null) {
      return Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          for (var i = 0; i < 3; i++) ...[
            if (i > 0) const SizedBox(width: 3),
            CircleAvatar(radius: 2.5, backgroundColor: widget.color),
          ],
        ],
      );
    }
    return AnimatedBuilder(
      animation: controller,
      builder: (context, _) {
        return Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            for (var i = 0; i < 3; i++) ...[
              if (i > 0) const SizedBox(width: 3),
              Builder(
                builder: (_) {
                  final phase = (controller.value - i * 0.16) % 1.0;
                  final wave = math.sin(phase * math.pi * 2);
                  final dy = wave > 0 ? -wave * 3.0 : 0.0;
                  final opacity = 0.4 + (wave > 0 ? wave * 0.6 : 0.0);
                  return Transform.translate(
                    offset: Offset(0, dy),
                    child: Opacity(
                      opacity: opacity,
                      child: CircleAvatar(
                        radius: 2.5,
                        backgroundColor: widget.color,
                      ),
                    ),
                  );
                },
              ),
            ],
          ],
        );
      },
    );
  }
}
