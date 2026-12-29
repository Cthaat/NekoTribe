import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/i18n/app_localizations.dart';
import '../../../shared/motion/spring_pro_widgets.dart';
import '../../../shared/motion/theme_reveal.dart';
import '../../../shared/theme/app_theme.dart';
import '../../../shared/theme/theme_color_picker.dart';
import '../../../shared/theme/tokens.dart';
import '../../../shared/widgets/app_avatar.dart';
import '../../../shared/widgets/responsive.dart';
import '../../../shared/widgets/glass/liquid_glass_bars.dart';
import '../../../shared/widgets/glass/liquid_glass_controls.dart';
import '../../../shared/widgets/glass/liquid_glass_surface.dart';
import '../../../shared/widgets/glass/liquid_glass_tokens.dart';
import '../../../shared/widgets/safe_back_button.dart';
import '../../../shared/widgets/ui/settings_group.dart';
import '../../../shared/widgets/ui/surface_card.dart';

part 'appearance_preview.dart';
part 'appearance_theme.dart';
part 'appearance_display.dart';
part 'appearance_motion.dart';
part 'appearance_segmented_control.dart';

class AppearanceScreen extends ConsumerStatefulWidget {
  const AppearanceScreen({super.key});

  @override
  ConsumerState<AppearanceScreen> createState() => _AppearanceScreenState();
}

class _AppearanceScreenState extends ConsumerState<AppearanceScreen> {
  String _studioTab = 'optics';
  int _studioPulseCount = 0;
  String _motionPreviewTab = 'one';

  @override
  Widget build(BuildContext context) {
    final l10n = AppLocalizations.of(context);
    final social = SocialColors.of(context);
    return Scaffold(
      backgroundColor: social.surfaceBase,
      extendBodyBehindAppBar: true,
      appBar: LiquidGlassAppBar(
        leading: const SafeBackButton(fallbackRoute: '/me'),
        title: Text(l10n.t('settings.appearance.title')),
      ),
      body: Align(
        alignment: Alignment.topCenter,
        child: ConstrainedBox(
          constraints: const BoxConstraints(
            maxWidth: AppBreakpoints.contentMaxWidth,
          ),
          child: ListView(
            padding: EdgeInsets.fromLTRB(
              16,
              kToolbarHeight + MediaQuery.paddingOf(context).top + 12,
              16,
              96,
            ),
            children: [
              _AppearancePreview(
                tab: _studioTab,
                pulses: _studioPulseCount,
                onSelect: (value) => setState(() => _studioTab = value),
                onPulse: () => setState(() => _studioPulseCount++),
              ),
              const _GlassPreference(),
              const _ThemeModePreference(),
              const _ThemeColorPreference(),
              const _FontSizePreference(),
              const _LanguagePreference(),
              const _CompactPreference(),
              _MotionFeelPreference(
                previewTab: _motionPreviewTab,
                onPreviewChanged: (v) => setState(() => _motionPreviewTab = v),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
