import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/directional_switcher.dart';
import '../../../shared/motion/spring_pro_widgets.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/safe_back_button.dart';
import 'billing_sandbox_panel.dart';
import 'pro_live_usage_ledger.dart';

part 'pro_plan_grid.dart';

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
        features: [for (var i = 0; i < 5; i++) l10n.t('pro_pricing.free.f$i')],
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
        features: [for (var i = 0; i < 5; i++) l10n.t('pro_pricing.byok.f$i')],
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
        features: [for (var i = 0; i < 5; i++) l10n.t('pro_pricing.pro.f$i')],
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
                KeyedSubtree(key: _usageKey, child: const ProLiveUsageLedger()),
                if (billingSandboxEnabled && _mode == _ProPricingMode.personal)
                  const BillingSandboxPanel(),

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
