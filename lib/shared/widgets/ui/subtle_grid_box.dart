// 细微几何网格底纹容器 `SubtleGridBox`：为登录品牌面板与柔和表面提供低饱和度等距网格背景。
// 通过 `CustomPaint` 半像素对齐绘制 1px 网格线，并在需要背景色或圆角裁切时按需包裹装饰层。

import 'package:flutter/material.dart';

import '../../theme/tokens.dart';

/// Paints a quiet 20px geometric grid texture (~3.5% opacity) for brand panels
/// and subtle tonal surfaces without decorative color gradients.
/// 在子组件背后绘制低对比度几何网格线的装饰容器，默认步长 20px 且网格线颜色取自 `SocialColors.gridLine`。
class SubtleGridBox extends StatelessWidget {
  const SubtleGridBox({
    super.key,
    required this.child,
    this.gridSize = 20,
    this.lineColor,
    this.backgroundColor,
    this.borderRadius,
    this.padding,
  });

  final Widget child;
  final double gridSize;
  final Color? lineColor;
  final Color? backgroundColor;
  final BorderRadius? borderRadius;
  final EdgeInsetsGeometry? padding;

  @override
  Widget build(BuildContext context) {
    final effectiveLineColor = lineColor ?? SocialColors.of(context).gridLine;
    Widget content = padding == null
        ? child
        : Padding(padding: padding!, child: child);

    content = CustomPaint(
      painter: _SubtleGridPainter(
        gridSize: gridSize,
        lineColor: effectiveLineColor,
      ),
      child: content,
    );

    // 仅在存在背景色或圆角需求时额外套用 DecoratedBox/ClipRRect，避免无意义的渲染层开销
    if (backgroundColor != null || borderRadius != null) {
      content = DecoratedBox(
        decoration: BoxDecoration(
          color: backgroundColor,
          borderRadius: borderRadius,
        ),
        child: borderRadius == null
            ? content
            : ClipRRect(borderRadius: borderRadius!, child: content),
      );
    }

    return content;
  }
}

/// 负责绘制等距横纵网格线的 `CustomPainter`，仅在 `gridSize` 或 `lineColor` 变化时重绘。
class _SubtleGridPainter extends CustomPainter {
  const _SubtleGridPainter({required this.gridSize, required this.lineColor});

  final double gridSize;
  final Color lineColor;

  @override
  void paint(Canvas canvas, Size size) {
    if (gridSize <= 0 || size.isEmpty) return;
    final paint = Paint()
      ..color = lineColor
      ..strokeWidth = 1
      ..style = PaintingStyle.stroke;

    // 从 0.5 像素起笔对齐物理像素中心，避免 1px 细线因亚像素插值变得模糊发虚
    for (double x = 0.5; x < size.width; x += gridSize) {
      canvas.drawLine(Offset(x, 0), Offset(x, size.height), paint);
    }
    for (double y = 0.5; y < size.height; y += gridSize) {
      canvas.drawLine(Offset(0, y), Offset(size.width, y), paint);
    }
  }

  @override
  bool shouldRepaint(_SubtleGridPainter oldDelegate) {
    return oldDelegate.gridSize != gridSize ||
        oldDelegate.lineColor != lineColor;
  }
}
