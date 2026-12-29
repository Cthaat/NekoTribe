part of 'pro_screen.dart';

class _PlanColumnData {
  const _PlanColumnData({
    required this.name,
    required this.tagline,
    required this.price,
    required this.priceNote,
    required this.cta,
    required this.onAction,
    required this.features,
    this.badge,
    this.priceUnit,
    this.recommended = false,
    this.compactPrice = false,
    this.inheritPrefix,
  });

  final String name;
  final String? badge;
  final String tagline;
  final String price;
  final String? priceUnit;
  final String priceNote;
  final String cta;
  final VoidCallback onAction;
  final List<String> features;
  final bool recommended;
  final bool compactPrice;
  final String? inheritPrefix;
}

class _SharedHairlinePlanGrid extends StatelessWidget {
  const _SharedHairlinePlanGrid({super.key, required this.plans});

  final List<_PlanColumnData> plans;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final borderColor = scheme.outlineVariant;

    return Container(
      decoration: BoxDecoration(
        color: scheme.surface,
        borderRadius: BorderRadius.circular(10),
        border: Border.all(color: borderColor),
      ),
      clipBehavior: Clip.antiAlias,
      child: LayoutBuilder(
        builder: (context, constraints) {
          final wide = constraints.maxWidth >= (plans.length == 3 ? 820 : 620);
          if (wide) {
            return IntrinsicHeight(
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (var i = 0; i < plans.length; i++)
                    Expanded(
                      child: Container(
                        decoration: BoxDecoration(
                          color: plans[i].recommended
                              ? scheme.onSurface.withValues(alpha: 0.03)
                              : Colors.transparent,
                          border: i > 0
                              ? Border(left: BorderSide(color: borderColor))
                              : null,
                        ),
                        child: _PlanColumnBody(plan: plans[i]),
                      ),
                    ),
                ],
              ),
            );
          }
          return Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              for (var i = 0; i < plans.length; i++)
                Container(
                  decoration: BoxDecoration(
                    color: plans[i].recommended
                        ? scheme.onSurface.withValues(alpha: 0.03)
                        : Colors.transparent,
                    border: i > 0
                        ? Border(top: BorderSide(color: borderColor))
                        : null,
                  ),
                  child: _PlanColumnBody(plan: plans[i]),
                ),
            ],
          );
        },
      ),
    );
  }
}

class _PlanColumnBody extends StatelessWidget {
  const _PlanColumnBody({required this.plan});

  final _PlanColumnData plan;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final borderColor = scheme.outlineVariant;

    return Padding(
      padding: const EdgeInsets.all(22),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Expanded(
                child: Text(
                  plan.name,
                  style: AppEditorialType.style(
                    fontSize: 21,
                    color: scheme.onSurface,
                  ),
                ),
              ),
              if (plan.badge != null) ...[
                const SizedBox(width: 8),
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 10,
                    vertical: 3,
                  ),
                  decoration: BoxDecoration(
                    color: plan.recommended
                        ? scheme.surface
                        : Colors.transparent,
                    borderRadius: BorderRadius.circular(999),
                    border: Border.all(color: borderColor),
                  ),
                  child: Text(
                    plan.badge!,
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.w500,
                      color: plan.recommended
                          ? scheme.onSurface
                          : scheme.onSurfaceVariant,
                    ),
                  ),
                ),
              ],
            ],
          ),
          const SizedBox(height: 8),
          ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 38),
            child: Text(
              plan.tagline,
              style: TextStyle(
                fontSize: 13,
                height: 1.5,
                color: scheme.onSurfaceVariant,
              ),
            ),
          ),
          const SizedBox(height: 14),
          ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 38),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.baseline,
              textBaseline: TextBaseline.alphabetic,
              children: [
                Text(
                  plan.price,
                  style: TextStyle(
                    fontSize: plan.compactPrice ? 25 : 30,
                    fontWeight: FontWeight.w600,
                    height: 1.1,
                    letterSpacing: -0.5,
                    fontFeatures: const [FontFeature.tabularFigures()],
                    color: scheme.onSurface,
                  ),
                ),
                if (plan.priceUnit != null) ...[
                  const SizedBox(width: 6),
                  Text(
                    plan.priceUnit!,
                    style: TextStyle(
                      fontSize: 13,
                      color: scheme.onSurfaceVariant,
                    ),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(height: 6),
          ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 34),
            child: Text(
              plan.priceNote,
              style: TextStyle(
                fontSize: 12,
                height: 1.45,
                color: scheme.onSurfaceVariant,
              ),
            ),
          ),
          const SizedBox(height: 16),
          SizedBox(
            height: 38,
            child: plan.recommended
                ? FilledButton(
                    onPressed: plan.onAction,
                    style: FilledButton.styleFrom(
                      backgroundColor: scheme.onSurface,
                      foregroundColor: scheme.surface,
                      elevation: 0,
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(8),
                      ),
                    ),
                    child: Text(
                      plan.cta,
                      style: const TextStyle(
                        fontSize: 13.5,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                  )
                : OutlinedButton(
                    onPressed: plan.onAction,
                    style: OutlinedButton.styleFrom(
                      foregroundColor: scheme.onSurface,
                      side: BorderSide(color: borderColor),
                      elevation: 0,
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(8),
                      ),
                    ),
                    child: Text(
                      plan.cta,
                      style: const TextStyle(
                        fontSize: 13.5,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                  ),
          ),
          const SizedBox(height: 20),
          Divider(height: 1, color: borderColor),
          const SizedBox(height: 18),
          if (plan.inheritPrefix != null) ...[
            Text(
              plan.inheritPrefix!,
              style: TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.w600,
                color: scheme.onSurface,
              ),
            ),
            const SizedBox(height: 10),
          ],
          for (var i = 0; i < plan.features.length; i++) ...[
            if (i > 0) const SizedBox(height: 10),
            Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Padding(
                  padding: const EdgeInsets.only(top: 2),
                  child: Icon(
                    Icons.check_rounded,
                    size: 15,
                    color: plan.recommended
                        ? scheme.onSurface
                        : scheme.onSurfaceVariant,
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    plan.features[i],
                    style: TextStyle(
                      fontSize: 13,
                      height: 1.45,
                      fontWeight: i == 0 && plan.recommended
                          ? FontWeight.w500
                          : FontWeight.w400,
                      color: i == 0 && plan.recommended
                          ? scheme.onSurface
                          : scheme.onSurfaceVariant,
                    ),
                  ),
                ),
              ],
            ),
          ],
        ],
      ),
    );
  }
}
