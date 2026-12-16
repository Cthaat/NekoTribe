// 聊天消息附属展示组件与引用定位工具。
// 提供引用回复条（`ChatReplyQuote`）、表情反应胶囊（`ChatReactionChip`）、消息动效与长按快捷操作包装器（`ChatMessageMotion`），
// 以及面向反向可变行高列表的跨页引用跳转算法 `revealChatQuote`，供频道页与私信页复用。

import 'package:flutter/material.dart';

import '../../../shared/motion/entrance.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_surface.dart';
import '../../../shared/widgets/glass/liquid_glass_tokens.dart';
import '../domain/chat_models.dart';

/// 消息气泡内嵌的被引用消息预览条，左侧带主题色竖条，点击可跳转定位原消息。
class ChatReplyQuote extends StatelessWidget {
  const ChatReplyQuote({super.key, required this.replyTo, this.onTap});

  final V2ChatMessageReply replyTo;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return InkWell(onTap: onTap, child: Container(
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
      decoration: BoxDecoration(
        color: theme.colorScheme.surfaceContainerHighest.withValues(
          alpha: 0.55,
        ),
        border: Border(
          left: BorderSide(color: theme.colorScheme.primary, width: 3),
        ),
        borderRadius: BorderRadius.circular(8),
      ),
      child: Row(
        children: [
          const Icon(Icons.reply_rounded, size: 16),
          const SizedBox(width: 6),
          Flexible(
            child: Text(
              '${replyTo.authorName}: ${replyTo.content}',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.bodySmall,
            ),
          ),
        ],
      ),
    ));
  }
}

/// 单个表情反应胶囊按钮，依据 `reactedByMe` 区分高亮态并在数量变化时播放弹跳动效。
class ChatReactionChip extends StatelessWidget {
  const ChatReactionChip({super.key, required this.reaction, this.onPressed});

  final V2ChatReactionSummary reaction;
  final VoidCallback? onPressed;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return ActionChip(
      visualDensity: VisualDensity.compact,
      side: BorderSide(
        color: reaction.reactedByMe
            ? theme.colorScheme.primary.withValues(alpha: 0.45)
            : theme.dividerColor,
      ),
      backgroundColor: reaction.reactedByMe
          ? theme.colorScheme.primaryContainer.withValues(alpha: 0.55)
          : theme.colorScheme.surfaceContainerHighest.withValues(alpha: 0.5),
      label: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          SpringPop(value: (reaction.count, reaction.reactedByMe),
            from: .8, child: Text(reaction.emoji)),
          const SizedBox(width: 4),
          Text('${reaction.count}'),
        ],
      ),
      onPressed: onPressed,
    );
  }
}

/// 长按消息弹出的快捷操作定义：`run` 为 `null` 时该操作会被过滤隐藏。
typedef ChatQuickAction = ({IconData icon, String label, VoidCallback? run});

/// 消息行交互与动效容器：统一承载长按快捷菜单、定位高亮脉冲与新消息入场位移。
class ChatMessageMotion extends StatefulWidget {
  const ChatMessageMotion({super.key, required this.child, required this.actions, this.enter = false});
  final Widget child;
  final List<ChatQuickAction> actions;
  /// 是否在首次挂载时播放新消息上滑入场动画。
  final bool enter;
  @override
  State<ChatMessageMotion> createState() => ChatMessageMotionState();
}

/// `ChatMessageMotion` 的公开状态类，对外暴露 `highlight()` 供引用跳转后触发定位闪烁。
class ChatMessageMotionState extends State<ChatMessageMotion> {
  /// 高亮脉冲递增计数器，每次自增通过 `ValueKey` 重建补间动画以重播高亮。
  int _pulse = 0;
  /// 冻结初始 `enter` 标记，避免列表后续刷新时重复播放入场动画。
  late final bool _enter = widget.enter;
  /// 触发一次定位高亮脉冲，用于引导用户视线聚焦到目标消息。
  void highlight() => setState(() => _pulse++);

  /// 弹出 Liquid Glass 快捷操作浮层，关闭后执行对应 `IconData` 匹配的操作回调。
  Future<void> _showActions() async {
    final visible = widget.actions.where((action) => action.run != null).toList();
    final choice = await showDialog<IconData>(context: context, builder: (sheet) => Dialog(
      backgroundColor: Colors.transparent, elevation: 0,
      child: LiquidGlassSurface(preset: LiquidGlassPreset.popover,
        borderRadius: BorderRadius.circular(AppRadius.card),
        child: Wrap(alignment: WrapAlignment.center, children: [
          for (final action in visible)
            IconButton(tooltip: action.label, icon: Icon(action.icon),
              onPressed: () => Navigator.pop(sheet, action.icon)),
        ]),
      ),
    ));
    if (mounted && choice != null) {
      for (final action in widget.actions.where((item) => item.icon == choice)) {
        action.run?.call();
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final content = GestureDetector(
      onLongPress: widget.actions.any((action) => action.run != null) ? _showActions : null,
      child: widget.child,
    );
    // 尊重系统减少动态效果偏好：减弱脉冲渐变并跳过入场平移动效。
    final reduced = AppMotion.reduced(context);
    final pulse = TweenAnimationBuilder<double>(
      key: ValueKey(_pulse),
      tween: Tween(begin: _pulse == 0 ? 0 : 1, end: 0),
      duration: reduced ? const Duration(milliseconds: 600) : const Duration(milliseconds: 900),
      builder: (_, t, inner) => DecoratedBox(
        decoration: BoxDecoration(
          color: Theme.of(context).colorScheme.primary.withValues(alpha: (reduced && t > 0 ? 1 : t) * .18),
          borderRadius: BorderRadius.circular(AppRadius.tile),
        ), child: inner),
      child: content,
    );
    if (!_enter || reduced) return pulse;
    return TweenAnimationBuilder<double>(
      tween: Tween(begin: 0, end: 1), duration: const Duration(milliseconds: 480),
      curve: const LiquidSnapCurve(), builder: (_, t, inner) =>
        Transform.translate(offset: Offset(0, 14 * (1 - t)), child: inner), child: pulse,
    );
  }
}

/// Reverse chat lists have variable row heights. Walk mounted viewport ranges
/// until Flutter can reveal the target precisely, fetching history as needed.
/// 在反向可变行高聊天列表中定位指定消息 ID：
/// 1) 若目标尚未加载，循环调用 `loadOlder` 拉取更早历史直至命中、无更多历史或列表长度不再增长；
/// 2) 若目标尚未挂载到视口，以 0.8 视口高度为步长朝目标索引方向逐帧跳跃滚动，挂载后精准居中并触发高亮。
Future<void> revealChatQuote({
  required int id, required ScrollController scroll,
  required Map<int, GlobalKey> keys, required List<int> Function() ids,
  required Future<void> Function() loadOlder, required bool Function() hasOlder,
  required bool Function() current,
}) async {
  var rows = ids();
  // 第一阶段：目标不在当前已加载序列中时持续翻页拉取历史。
  while (current() && !rows.contains(id) && hasOlder()) {
    await loadOlder();
    if (!current()) return;
    final next = ids();
    // 防止服务端返回空增量时陷入死循环。
    if (next.length == rows.length) return;
    rows = next;
  }
  // 第二阶段：沿着已加载消息序列分步探测滚动，直到目标 Widget 挂载进入 RenderTree。
  while (current() && scroll.hasClients) {
    final row = keys[id];
    final context = row?.currentContext;
    if (context != null) {
      await Scrollable.ensureVisible(context, alignment: .5,
        duration: AppMotion.resolve(context, AppMotion.base));
      if (current()) (row?.currentState as ChatMessageMotionState?)?.highlight();
      return;
    }
    final position = scroll.position;
    rows = ids();
    final index = rows.indexOf(id);
    // 以当前首个已挂载行的索引作为锚点判断滚动方向（reverse 列表中更大索引更靠上方）。
    final first = rows.indexWhere((key) => keys[key]?.currentContext != null);
    if (first < 0 || index < 0) return;
    final step = position.viewportDimension * (index < first ? -.8 : .8);
    final next = (position.pixels + step).clamp(position.minScrollExtent, position.maxScrollExtent);
    // 已触达滚动边界且目标仍未挂载时安全退出。
    if ((next - position.pixels).abs() < .5) return;
    scroll.jumpTo(next.toDouble());
    await WidgetsBinding.instance.endOfFrame;
  }
}
