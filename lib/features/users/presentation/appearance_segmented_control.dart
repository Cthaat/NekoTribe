part of 'appearance_screen.dart';

class _TonalSegmentOption<T> {
  const _TonalSegmentOption({
    required this.value,
    required this.label,
    this.icon,
  });

  final T value;
  final String label;
  final IconData? icon;
}

class _TonalSegmentedControl<T> extends StatelessWidget {
  const _TonalSegmentedControl({
    required this.selected,
    required this.options,
    required this.onSelected,
    this.onSelectedWithOrigin,
  });

  final T selected;
  final List<_TonalSegmentOption<T>> options;
  final ValueChanged<T> onSelected;
  final void Function(T value, Offset globalOrigin)? onSelectedWithOrigin;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final social = SocialColors.of(context);
    final selectedIndex = options.indexWhere((o) => o.value == selected);
    final activeIndex = selectedIndex < 0 ? 0 : selectedIndex;
    final dur = AppMotion.baseOf(context);
    final curve = AppMotion.curveOf(context);

    return Container(
      width: double.infinity,
      padding: const EdgeInsets.all(4),
      decoration: BoxDecoration(
        color: social.surfaceSubtle,
        borderRadius: BorderRadius.circular(AppRadius.pill),
      ),
      child: LayoutBuilder(
        builder: (context, constraints) {
          final count = options.isEmpty ? 1 : options.length;
          final slotWidth = constraints.maxWidth / count;
          return Stack(
            children: [
              Positioned.fill(
                child: Align(
                  alignment: Alignment.centerLeft,
                  child: TweenAnimationBuilder<double>(
                    tween: Tween<double>(end: activeIndex * slotWidth),
                    duration: dur,
                    curve: curve,
                    builder: (context, offsetX, child) => Transform.translate(
                      offset: Offset(offsetX, 0),
                      child: child,
                    ),
                    child: Container(
                      width: slotWidth,
                      decoration: BoxDecoration(
                        color: social.surfaceCard,
                        borderRadius: BorderRadius.circular(AppRadius.pill),
                      ),
                    ),
                  ),
                ),
              ),
              Row(
                children: [
                  for (final option in options)
                    Expanded(
                      child: Semantics(
                        button: true,
                        selected: option.value == selected,
                        child: Material(
                          type: MaterialType.transparency,
                          child: Builder(
                            builder: (itemContext) => InkWell(
                              borderRadius: BorderRadius.circular(
                                AppRadius.pill,
                              ),
                              onTap: () {
                                final handler = onSelectedWithOrigin;
                                if (handler != null) {
                                  final box =
                                      itemContext.findRenderObject()
                                          as RenderBox?;
                                  final origin = box != null && box.hasSize
                                      ? box.localToGlobal(
                                          box.size.center(Offset.zero),
                                        )
                                      : Offset.zero;
                                  handler(option.value, origin);
                                } else {
                                  onSelected(option.value);
                                }
                              },
                              child: Padding(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 10,
                                  vertical: 9,
                                ),
                                child: Row(
                                  mainAxisAlignment: MainAxisAlignment.center,
                                  children: [
                                    if (option.icon != null) ...[
                                      Icon(
                                        option.icon,
                                        size: 16,
                                        color: option.value == selected
                                            ? scheme.onSurface
                                            : scheme.onSurfaceVariant,
                                      ),
                                      const SizedBox(width: 6),
                                    ],
                                    Flexible(
                                      child: Text(
                                        option.label,
                                        maxLines: 1,
                                        overflow: TextOverflow.ellipsis,
                                        style: theme.textTheme.labelLarge
                                            ?.copyWith(
                                              fontWeight:
                                                  option.value == selected
                                                  ? FontWeight.w600
                                                  : FontWeight.w500,
                                              color: option.value == selected
                                                  ? scheme.onSurface
                                                  : scheme.onSurfaceVariant,
                                            ),
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                ],
              ),
            ],
          );
        },
      ),
    );
  }
}
