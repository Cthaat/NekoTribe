// 视口可见性相交检测工具：判断任意挂载中的 `BuildContext` 对应的 `RenderBox` 当前是否落在屏幕与祖先滚动视口可见范围内。
// 常用于媒体自动播放控制、列表曝光统计等需要精准感知嵌套滚动裁剪结果的场景。

import 'package:flutter/rendering.dart';
import 'package:flutter/widgets.dart';

/// 检测 `context` 对应的渲染节点是否与屏幕边界及所有祖先 `RenderAbstractViewport` 存在非空交集。
/// 未挂载、尚无尺寸或被任意一层滚动视口完全裁出时返回 `false`。
bool intersectsVisibleViewport(BuildContext context) {
  final box = context.findRenderObject();
  if (box is! RenderBox || !box.attached || !box.hasSize) return false;
  // 先将自身绘制矩形变换到全局坐标系并与窗口可视尺寸求交
  var bounds = MatrixUtils.transformRect(
    box.getTransformTo(null),
    box.paintBounds,
  ).intersect(Offset.zero & MediaQuery.sizeOf(context));
  if (bounds.isEmpty) return false;
  // 沿渲染树向上遍历每一层嵌套滚动视口（如 CustomScrollView/PageView），逐级收紧可见交集
  var viewport = RenderAbstractViewport.maybeOf(box.parent);
  while (viewport != null) {
    final area = MatrixUtils.transformRect(
      viewport.getTransformTo(null),
      viewport.paintBounds,
    );
    bounds = bounds.intersect(area);
    if (bounds.isEmpty) return false;
    viewport = RenderAbstractViewport.maybeOf(viewport.parent);
  }
  return true;
}
