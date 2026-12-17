import 'package:flutter/material.dart';

import '../theme/tokens.dart';

/// Smoothly switches tab content with directional compositor translation and fade.
class DirectionalTabSwitcher extends StatefulWidget {
  const DirectionalTabSwitcher({
    super.key,
    required this.index,
    required this.child,
    this.slideDistance = 16,
    this.duration = AppMotion.base,
  });

  final int index;
  final Widget child;
  final double slideDistance;
  final Duration duration;

  @override
  State<DirectionalTabSwitcher> createState() => _DirectionalTabSwitcherState();
}

class _DirectionalTabSwitcherState extends State<DirectionalTabSwitcher> {
  int _direction = 1;

  @override
  void didUpdateWidget(covariant DirectionalTabSwitcher oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.index != oldWidget.index) {
      _direction = widget.index > oldWidget.index ? 1 : -1;
    }
  }

  @override
  Widget build(BuildContext context) {
    final reduced = AppMotion.reduced(context);
    final activeKey = widget.child.key ?? ValueKey<int>(widget.index);
    final keyedChild = widget.child.key == null
        ? KeyedSubtree(key: activeKey, child: widget.child)
        : widget.child;

    final activeDuration = widget.duration == AppMotion.base
        ? AppMotion.baseOf(context)
        : AppMotion.resolve(context, widget.duration);
    return AnimatedSwitcher(
      duration: activeDuration,
      reverseDuration: AppMotion.fastOf(context),
      switchInCurve: AppMotion.curveOf(context),
      switchOutCurve: AppMotion.standardCurve,
      layoutBuilder: (currentChild, previousChildren) => Stack(
        alignment: Alignment.topCenter,
        fit: StackFit.passthrough,
        children: [
          ...previousChildren,
          if (currentChild != null) currentChild,
        ],
      ),
      transitionBuilder: (child, animation) {
        if (reduced) {
          return FadeTransition(opacity: animation, child: child);
        }
        final incoming = child.key == activeKey;
        final sign = Directionality.of(context) == TextDirection.rtl
            ? -_direction
            : _direction;
        final startDx = incoming
            ? sign * widget.slideDistance
            : -sign * widget.slideDistance * 0.65;
        return AnimatedBuilder(
          animation: animation,
          builder: (context, inner) {
            final dx = startDx * (1.0 - animation.value);
            return FadeTransition(
              opacity: animation,
              child: Transform.translate(
                offset: Offset(dx, 0),
                child: inner,
              ),
            );
          },
          child: child,
        );
      },
      child: keyedChild,
    );
  }
}
