import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/directional_switcher.dart';
import '../../../shared/motion/spring_pro_widgets.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/safe_back_button.dart';
import 'pro_live_usage_ledger.dart';

enum _ProPricingMode { personal, selfHost }

class ProScreen extends StatefulWidget {
  const ProScreen({super.key});

  @override
  State<ProScreen> createState() => _ProScreenState();
}

class _ProScreenState extends State<ProScreen> {
  _ProPricingMode _mode = _ProPricingMode.personal;
  int? _openFaq = 0;
  final GlobalKey _usageKey = GlobalKey();

  void _scrollToUsage() {
    final ctx = _usageKey.currentContext;
    if (ctx == null) return;
    Scrollable.ensureVisible(
      ctx,
      duration: AppMotion.slowOf(context),
      curve: AppMotion.curveOf(context),
      alignment: 0.08,
    );
  }

  void _safeGo(String path) {
    final router = GoRouter.maybeOf(context);
    if (router != null) {
      router.push(path);
    }
  }

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final scheme = Theme.of(context).colorScheme;
    final social = SocialColors.of(context);
    final borderColor = scheme.outlineVariant;

    final personalPlans = [
      _PlanColumnData(
        name: l10n.t('pro_pricing.free.name'),
        tagline: l10n.t('pro_pricing.free.tagline'),
        price: l10n.t('pro_pricing.free.price'),
        priceNote: l10n.t('pro_pricing.free.note'),
        cta: l10n.t('pro_pricing.free.cta'),
        onAction: () => _safeGo('/ai/writing'),
        features: [
          for (var i = 0; i < 5; i++) l10n.t('pro_pricing.free.f$i'),
        ],
      ),
      _PlanColumnData(
        name: l10n.t('pro_pricing.byok.name'),
        badge: l10n.t('pro_pricing.byok.badge'),
        tagline: l10n.t('pro_pricing.byok.tagline'),
        price: l10n.t('pro_pricing.byok.price'),
        priceUnit: l10n.t('pro_pricing.byok.unit'),
        priceNote: l10n.t('pro_pricing.byok.note'),
        cta: l10n.t('pro_pricing.byok.cta'),
        recommended: true,
        inheritPrefix: l10n.t('pro_pricing.byok.inherit'),
        onAction: () => _safeGo('/settings/ai-provider'),
        features: [
          for (var i = 0; i < 5; i++) l10n.t('pro_pricing.byok.f$i'),
        ],
      ),
      _PlanColumnData(
        name: l10n.t('pro_pricing.pro.name'),
        badge: l10n.t('pro_pricing.pro.badge'),
        tagline: l10n.t('pro_pricing.pro.tagline'),
        price: l10n.t('pro_pricing.pro.price'),
        compactPrice: true,
        priceNote: l10n.t('pro_pricing.pro.note'),
        cta: l10n.t('pro_pricing.pro.cta'),
        inheritPrefix: l10n.t('pro_pricing.pro.inherit'),
        onAction: _scrollToUsage,
        features: [
          for (var i = 0; i < 5; i++) l10n.t('pro_pricing.pro.f$i'),
        ],
      ),
    ];

    final selfHostPlans = [
      _PlanColumnData(
        name: l10n.t('pro_pricing.self.solo.name'),
        badge: l10n.t('pro_pricing.self.solo.badge'),
        tagline: l10n.t('pro_pricing.self.solo.tagline'),
        price: l10n.t('pro_pricing.self.solo.price'),
        priceNote: l10n.t('pro_pricing.self.solo.note'),
        cta: l10n.t('pro_pricing.self.solo.cta'),
        recommended: true,
        onAction: () => _safeGo('/settings/ai-provider'),
        features: [
          for (var i = 0; i < 4; i++) l10n.t('pro_pricing.self.solo.f$i'),
        ],
      ),
      _PlanColumnData(
        name: l10n.t('pro_pricing.self.team.name'),
        badge: l10n.t('pro_pricing.self.team.badge'),
        tagline: l10n.t('pro_pricing.self.team.tagline'),
        price: l10n.t('pro_pricing.self.team.price'),
        compactPrice: true,
        priceNote: l10n.t('pro_pricing.self.team.note'),
        cta: l10n.t('pro_pricing.self.team.cta'),
        inheritPrefix: l10n.t('pro_pricing.self.team.inherit'),
        onAction: () => _safeGo('/settings'),
        features: [
          for (var i = 0; i < 4; i++) l10n.t('pro_pricing.self.team.f$i'),
        ],
      ),
    ];

    final compareGroups = [
      ProCompareGroupData(
        label: l10n.t('pro_pricing.compare.g_writing'),
        rows: [
          for (var i = 0; i < 3; i++)
            ProCompareRowData(
              label: l10n.t('pro_pricing.compare.w$i'),
              free: l10n.t('pro_pricing.compare.yes'),
              byok: l10n.t('pro_pricing.compare.yes'),
              pro: l10n.t('pro_pricing.compare.yes'),
            ),
        ],
      ),
      ProCompareGroupData(
        label: l10n.t('pro_pricing.compare.g_quota'),
        rows: [
          ProCompareRowData(
            label: l10n.t('pro_pricing.compare.q0'),
            free: l10n.t('pro_pricing.compare.q0_free'),
            byok: l10n.t('pro_pricing.compare.q0_byok'),
            pro: l10n.t('pro_pricing.compare.q0_pro'),
          ),
          ProCompareRowData(
            label: l10n.t('pro_pricing.compare.q1'),
            free: '—',
            byok: l10n.t('pro_pricing.compare.q1_byok'),
            pro: l10n.t('pro_pricing.compare.q1_pro'),
          ),
          ProCompareRowData(
            label: l10n.t('pro_pricing.compare.q2'),
            free: l10n.t('pro_pricing.free.price'),
            byok: l10n.t('pro_pricing.compare.q2_byok'),
            pro: l10n.t('pro_pricing.compare.q2_pro'),
          ),
        ],
      ),
      ProCompareGroupData(
        label: l10n.t('pro_pricing.compare.g_privacy'),
        rows: [
          ProCompareRowData(
            label: l10n.t('pro_pricing.compare.p0'),
            free: l10n.t('pro_pricing.compare.p0_val'),
            byok: l10n.t('pro_pricing.compare.p0_val'),
            pro: l10n.t('pro_pricing.compare.p0_val'),
          ),
          ProCompareRowData(
            label: l10n.t('pro_pricing.compare.p1'),
            free: '—',
            byok: l10n.t('pro_pricing.compare.p1_val'),
            pro: l10n.t('pro_pricing.compare.p1_val'),
          ),
          ProCompareRowData(
            label: l10n.t('pro_pricing.compare.p2'),
            free: l10n.t('pro_pricing.compare.p2_val'),
            byok: l10n.t('pro_pricing.compare.p2_val'),
            pro: l10n.t('pro_pricing.compare.p2_val'),
          ),
        ],
      ),
    ];

    return Scaffold(
      backgroundColor: social.surfaceBase,
      extendBodyBehindAppBar: true,
      appBar: LiquidGlassAppBar(
        leading: const SafeBackButton(fallbackRoute: '/me'),
        title: Text(l10n.t('account.resources.ai_title')),
      ),
      body: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 1024),
          child: SingleChildScrollView(
            padding: EdgeInsets.fromLTRB(
              16,
              kToolbarHeight + MediaQuery.paddingOf(context).top + 20,
              16,
              96,
            ),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                // Editorial Header + Segmented Mode Switcher
                LayoutBuilder(
                  builder: (context, constraints) {
                    final wide = constraints.maxWidth >= 720;
                    final titleBlock = Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          l10n.t('pro_pricing.title'),
                          style: AppEditorialType.style(
                            fontSize: wide ? 36 : 28,
                            color: scheme.onSurface,
                            height: 1.15,
                            letterSpacing: -0.5,
                          ),
                        ),
                        const SizedBox(height: 8),
                        ConstrainedBox(
                          constraints: const BoxConstraints(maxWidth: 600),
                          child: Text(
                            l10n.t('pro_pricing.subtitle'),
                            style: TextStyle(
                              fontSize: 14.5,
                              height: 1.55,
                              color: scheme.onSurfaceVariant,
                            ),
                          ),
                        ),
                      ],
                    );

                    final controlBlock = Column(
                      crossAxisAlignment: wide
                          ? CrossAxisAlignment.end
                          : CrossAxisAlignment.start,
                      children: [
                        SizedBox(
                          width: 248,
                          child: SpringSegmentedControl<_ProPricingMode>(
                            value: _mode,
                            onChanged: (next) => setState(() => _mode = next),
                            options: [
                              SpringSegmentOption(
                                value: _ProPricingMode.personal,
                                label: l10n.t('pro_pricing.mode.personal'),
                              ),
                              SpringSegmentOption(
                                value: _ProPricingMode.selfHost,
                                label: l10n.t('pro_pricing.mode.self_host'),
                              ),
                            ],
                          ),
                        ),
                        const SizedBox(height: 8),
                        InkWell(
                          onTap: () => _safeGo('/account/appearance'),
                          borderRadius: BorderRadius.circular(6),
                          child: Padding(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 4,
                              vertical: 3,
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                Icon(
                                  Icons.tune_rounded,
                                  size: 13,
                                  color: scheme.onSurfaceVariant,
                                ),
                                const SizedBox(width: 5),
                                Text(
                                  l10n.t('pro_pricing.motion_link'),
                                  style: TextStyle(
                                    fontSize: 12,
                                    color: scheme.onSurfaceVariant,
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                      ],
                    );

                    if (wide) {
                      return Row(
                        crossAxisAlignment: CrossAxisAlignment.end,
                        children: [
                          Expanded(child: titleBlock),
                          const SizedBox(width: 24),
                          controlBlock,
                        ],
                      );
                    }
                    return Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        titleBlock,
                        const SizedBox(height: 16),
                        controlBlock,
                      ],
                    );
                  },
                ),

                const SizedBox(height: 24),

                // Fluid Height + Shared-Axis Pricing Grid (Vercel 1px hairline)
                Builder(
                  builder: (context) {
                    final gridChild = DirectionalTabSwitcher(
                      index: _mode == _ProPricingMode.personal ? 0 : 1,
                      child: _SharedHairlinePlanGrid(
                        key: ValueKey<_ProPricingMode>(_mode),
                        plans: _mode == _ProPricingMode.personal
                            ? personalPlans
                            : selfHostPlans,
                      ),
                    );
                    if (AppMotion.reduced(context)) return gridChild;
                    return AnimatedSize(
                      duration: AppMotion.slowOf(context),
                      curve: AppMotion.curveOf(context),
                      alignment: Alignment.topCenter,
                      child: gridChild,
                    );
                  },
                ),

                const SizedBox(height: 48),

                // Live Account Usage Ledger (NumberFlow drums + SVG checkmark buttons)
                KeyedSubtree(
                  key: _usageKey,
                  child: const ProLiveUsageLedger(),
                ),

                const SizedBox(height: 48),

                // Dual-Axis Magnetic Comparison Table
                Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      l10n.t('pro_pricing.compare.title'),
                      style: AppEditorialType.style(
                        fontSize: 22,
                        color: scheme.onSurface,
                      ),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      l10n.t('pro_pricing.compare.subtitle'),
                      style: TextStyle(
                        fontSize: 13.5,
                        height: 1.5,
                        color: scheme.onSurfaceVariant,
                      ),
                    ),
                    const SizedBox(height: 16),
                    ProComparisonTable(
                      featureHeader: l10n.t('pro_pricing.compare.feature_col'),
                      columnHeaders: [
                        l10n.t('pro_pricing.compare.col_free'),
                        l10n.t('pro_pricing.compare.col_byok'),
                        l10n.t('pro_pricing.compare.col_pro'),
                      ],
                      groups: compareGroups,
                    ),
                  ],
                ),

                const SizedBox(height: 48),

                // Interruptible Spring FAQ Disclosure (no outer card)
                Text(
                  l10n.t('pro_pricing.faq.title'),
                  style: AppEditorialType.style(
                    fontSize: 22,
                    color: scheme.onSurface,
                  ),
                ),
                const SizedBox(height: 12),
                Container(
                  decoration: BoxDecoration(
                    border: Border.symmetric(
                      horizontal: BorderSide(color: borderColor),
                    ),
                  ),
                  child: Column(
                    children: [
                      for (var i = 0; i < 5; i++) ...[
                        if (i > 0) Divider(height: 1, color: borderColor),
                        SpringAccordionItem(
                          question: l10n.t('pro_pricing.faq.q$i'),
                          answer: l10n.t('pro_pricing.faq.a$i'),
                          open: _openFaq == i,
                          onToggle: () => setState(
                            () => _openFaq = _openFaq == i ? null : i,
                          ),
                        ),
                      ],
                    ],
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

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
