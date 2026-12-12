import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../../theme/tokens.dart';

/// Synchronized multi-slot OTP input backed by a single focusable [TextField]
/// so platform autofill, paste, and screen-reader semantics remain unified.
class OtpSlotInput extends StatefulWidget {
  const OtpSlotInput({
    super.key,
    required this.controller,
    this.length = 6,
    this.hasError = false,
    this.errorShakeKey = 0,
    this.labelText,
    this.enabled = true,
    this.onChanged,
    this.onSubmitted,
  });

  final TextEditingController controller;
  final int length;
  final bool hasError;
  final int errorShakeKey;
  final String? labelText;
  final bool enabled;
  final ValueChanged<String>? onChanged;
  final ValueChanged<String>? onSubmitted;

  @override
  State<OtpSlotInput> createState() => _OtpSlotInputState();
}

class _OtpSlotInputState extends State<OtpSlotInput>
    with SingleTickerProviderStateMixin {
  final FocusNode _focusNode = FocusNode();
  late final AnimationController _shakeController;
  bool _focused = false;

  @override
  void initState() {
    super.initState();
    _shakeController = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 300),
    );
    _focusNode.addListener(_handleFocusChange);
    widget.controller.addListener(_handleControllerChange);
  }

  @override
  void didUpdateWidget(covariant OtpSlotInput oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.controller != widget.controller) {
      oldWidget.controller.removeListener(_handleControllerChange);
      widget.controller.addListener(_handleControllerChange);
    }
    if (widget.errorShakeKey != oldWidget.errorShakeKey &&
        widget.errorShakeKey > 0 &&
        !AppMotion.reduced(context)) {
      _shakeController.forward(from: 0);
    }
  }

  void _handleFocusChange() {
    if (!mounted) return;
    setState(() => _focused = _focusNode.hasFocus);
  }

  void _handleControllerChange() {
    if (!mounted) return;
    setState(() {});
  }

  @override
  void dispose() {
    _focusNode.removeListener(_handleFocusChange);
    widget.controller.removeListener(_handleControllerChange);
    _focusNode.dispose();
    _shakeController.dispose();
    super.dispose();
  }

  double _shakeOffset(double progress) {
    if (progress <= 0 || progress >= 1) return 0;
    return math.sin(progress * math.pi * 4) * 5.0 * (1.0 - progress);
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final reduced = AppMotion.reduced(context);
    final text = widget.controller.text;
    final activeIndex = _focused
        ? math.min(text.length, widget.length - 1)
        : -1;

    final cellsRow = IgnorePointer(
      child: Row(
        children: [
          for (var i = 0; i < widget.length; i++) ...[
            if (i > 0) const SizedBox(width: 6),
            Expanded(
              child: _OtpCell(
                char: i < text.length ? text[i] : '',
                active: i == activeIndex,
                hasError: widget.hasError,
                reduced: reduced,
                scheme: scheme,
                textTheme: theme.textTheme,
              ),
            ),
          ],
        ],
      ),
    );

    final fieldOverlay = SizedBox(
      height: 48,
      child: TextField(
        controller: widget.controller,
        focusNode: _focusNode,
        enabled: widget.enabled,
        maxLength: widget.length,
        keyboardType: TextInputType.number,
        textInputAction: TextInputAction.done,
        showCursor: false,
        enableInteractiveSelection: false,
        style: const TextStyle(color: Colors.transparent, fontSize: 16),
        cursorColor: Colors.transparent,
        buildCounter:
            (_, {required currentLength, required isFocused, maxLength}) =>
                null,
        decoration: const InputDecoration(
          border: InputBorder.none,
          enabledBorder: InputBorder.none,
          focusedBorder: InputBorder.none,
          disabledBorder: InputBorder.none,
          errorBorder: InputBorder.none,
          focusedErrorBorder: InputBorder.none,
          filled: false,
          contentPadding: EdgeInsets.zero,
          isDense: true,
        ),
        onChanged: widget.onChanged,
        onSubmitted: widget.onSubmitted,
      ),
    );

    final interactiveStack = AnimatedBuilder(
      animation: _shakeController,
      builder: (context, child) => Transform.translate(
        offset: Offset(
          reduced ? 0 : _shakeOffset(_shakeController.value),
          0,
        ),
        child: child,
      ),
      child: Semantics(
        label: widget.labelText,
        child: SizedBox(
          height: 48,
          child: Stack(
            alignment: Alignment.center,
            children: [
              cellsRow,
              Positioned.fill(child: fieldOverlay),
            ],
          ),
        ),
      ),
    );

    if (widget.labelText == null) return interactiveStack;

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Padding(
          padding: const EdgeInsets.only(bottom: 6),
          child: Text(
            widget.labelText!,
            style: theme.textTheme.labelMedium?.copyWith(
              color: widget.hasError ? scheme.error : scheme.onSurfaceVariant,
              fontWeight: FontWeight.w500,
            ),
          ),
        ),
        interactiveStack,
      ],
    );
  }
}

class _OtpCell extends StatelessWidget {
  const _OtpCell({
    required this.char,
    required this.active,
    required this.hasError,
    required this.reduced,
    required this.scheme,
    required this.textTheme,
  });

  final String char;
  final bool active;
  final bool hasError;
  final bool reduced;
  final ColorScheme scheme;
  final TextTheme textTheme;

  @override
  Widget build(BuildContext context) {
    final dark = scheme.brightness == Brightness.dark;
    final Color borderColor;
    final Color fillColor;
    final double borderWidth;

    if (hasError) {
      borderColor = scheme.error;
      fillColor = scheme.error.withValues(alpha: dark ? 0.16 : 0.08);
      borderWidth = active ? 1.8 : 1.5;
    } else if (active) {
      borderColor = scheme.primary;
      fillColor = scheme.primary.withValues(alpha: dark ? 0.12 : 0.06);
      borderWidth = 1.8;
    } else {
      borderColor = dark
          ? Colors.white.withValues(alpha: 0.12)
          : Colors.black.withValues(alpha: 0.09);
      fillColor = scheme.surfaceContainerLowest;
      borderWidth = 1.0;
    }

    return AnimatedContainer(
      duration: reduced ? Duration.zero : const Duration(milliseconds: 140),
      curve: AppMotion.glideCurve,
      height: 48,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: fillColor,
        borderRadius: BorderRadius.circular(12),
        border: Border.all(color: borderColor, width: borderWidth),
      ),
      child: Text(
        char.isEmpty ? '○' : char,
        style: textTheme.titleMedium?.copyWith(
          fontFeatures: const [FontFeature.tabularFigures()],
          fontWeight: FontWeight.w600,
          color: char.isEmpty
              ? (hasError
                  ? scheme.error.withValues(alpha: 0.45)
                  : scheme.onSurfaceVariant.withValues(alpha: 0.45))
              : (hasError ? scheme.error : scheme.onSurface),
        ),
      ),
    );
  }
}
