import 'dart:ui' show lerpDouble;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../theme/tokens.dart';

/// Pure immutable reorder helper that normalizes Flutter's [ReorderableListView]
/// post-removal `newIndex` convention.
List<T> reorderItems<T>(List<T> source, int oldIndex, int newIndex) {
  if (oldIndex < 0 ||
      oldIndex >= source.length ||
      newIndex < 0 ||
      newIndex > source.length) {
    return List<T>.of(source);
  }
  var targetIndex = newIndex;
  if (targetIndex > oldIndex) targetIndex -= 1;
  if (targetIndex == oldIndex ||
      targetIndex < 0 ||
      targetIndex >= source.length) {
    return List<T>.of(source);
  }
  final next = List<T>.of(source);
  final moved = next.removeAt(oldIndex);
  next.insert(targetIndex, moved);
  return next;
}

/// Horizontal drag-to-reorder container with tactile lift decoration and haptics.
class TactileHorizontalReorderList extends StatelessWidget {
  const TactileHorizontalReorderList({
    super.key,
    required this.itemCount,
    required this.itemKey,
    required this.itemBuilder,
    required this.onReorder,
    this.itemSpacing = 8,
  });

  final int itemCount;
  final Key Function(int index) itemKey;
  final Widget Function(BuildContext context, int index) itemBuilder;
  final void Function(int oldIndex, int newIndex) onReorder;
  final double itemSpacing;

  @override
  Widget build(BuildContext context) {
    final reduced = AppMotion.reduced(context);
    final scheme = Theme.of(context).colorScheme;
    final isDark = Theme.of(context).brightness == Brightness.dark;

    return ReorderableListView.builder(
      scrollDirection: Axis.horizontal,
      buildDefaultDragHandles: false,
      itemCount: itemCount,
      onReorderStart: (_) => HapticFeedback.mediumImpact(),
      onReorder: (oldIndex, newIndex) {
        HapticFeedback.selectionClick();
        onReorder(oldIndex, newIndex);
      },
      proxyDecorator: (child, index, animation) {
        return AnimatedBuilder(
          animation: animation,
          builder: (context, child) {
            final t = Curves.easeOutCubic.transform(animation.value);
            final scale = reduced ? 1.0 : lerpDouble(1.0, 1.04, t)!;
            return Transform.scale(
              scale: scale,
              child: DecoratedBox(
                decoration: BoxDecoration(
                  borderRadius: BorderRadius.circular(AppRadius.inner),
                  boxShadow: [
                    BoxShadow(
                      color: Colors.black.withValues(
                        alpha: (isDark ? 0.5 : 0.18) * t,
                      ),
                      blurRadius: 18 * t,
                      offset: Offset(0, 6 * t),
                    ),
                  ],
                  border: Border.all(
                    color: scheme.primary.withValues(alpha: 0.55 * t),
                    width: 1.5,
                  ),
                ),
                child: Material(
                  type: MaterialType.transparency,
                  child: child,
                ),
              ),
            );
          },
          child: child,
        );
      },
      itemBuilder: (context, index) => Padding(
        key: itemKey(index),
        padding: EdgeInsets.only(
          right: index == itemCount - 1 ? 0 : itemSpacing,
        ),
        child: itemBuilder(context, index),
      ),
    );
  }
}
