// 通用头像与媒体图片展示组件：提供圆形用户头像 `AppAvatar` 与圆角媒体图 `AppMediaImage`。
// 统一通过 Riverpod 的 `assetUrlResolverProvider` 解析资源完整地址并接入 `CachedNetworkImage` 缓存，
// 在头像缺失、命中占位图地址或加载失败时回退到确定性色板首字符/宠物标识，媒体图则支持 BlurHash 占位与减弱动效降级。

import 'package:cached_network_image/cached_network_image.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../features/media/presentation/b13_media_widgets.dart';
import '../../shared/providers/providers.dart';
import '../theme/tokens.dart';

/// 圆形用户头像组件，按 `size` 裁切为正圆并委托内部组件完成远程加载与兜底渲染。
/// 当 `url` 为空、为已知占位图或加载异常时，根据 `seed` 或 `name` 生成稳定的纯色底与首字符/图标。
class AppAvatar extends ConsumerWidget {
  const AppAvatar({
    super.key,
    required this.url,
    this.size = 40,
    this.name,
    this.seed,
  });

  final String? url;
  final double size;
  final String? name;
  final int? seed;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return ClipOval(
      child: SizedBox(
        width: size,
        height: size,
        child: _AvatarImage(url: url, size: size, name: name, seed: seed),
      ),
    );
  }
}

/// 负责头像地址解析、占位图拦截与网络图片缓存加载的内部实现。
class _AvatarImage extends ConsumerWidget {
  const _AvatarImage({
    required this.url,
    required this.size,
    this.name,
    this.seed,
  });

  final String? url;
  final double size;
  final String? name;
  final int? seed;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final rawUrl = url?.trim();
    // 空地址或命中已知默认占位图路径时直接走本地兜底视图，避免发起无意义的远程请求
    if (rawUrl == null || rawUrl.isEmpty || _isPlaceholderAvatarUrl(rawUrl)) {
      return _AvatarFallback(size: size, name: name, seed: seed);
    }
    // 经资源 URL 解析器补全域名/存储前缀后再交由图片缓存层加载
    final resolver = ref.watch(assetUrlResolverProvider);
    final resolved = resolver.resolve(rawUrl);
    return CachedNetworkImage(
      imageUrl: resolved,
      fit: BoxFit.cover,
      placeholder: (context, _) =>
          _AvatarFallback(size: size, name: name, seed: seed),
      errorWidget: (context, _, __) =>
          _AvatarFallback(size: size, name: name, seed: seed),
    );
  }
}

/// 判断头像 URL 是否指向已知静态默认占位图（如 shadcn 模板图或 `default-avatar.*`），
/// 命中后应跳过网络加载并改用本地主题适配的兜底头像。
bool _isPlaceholderAvatarUrl(String url) {
  final lower = url.toLowerCase();
  if (lower.endsWith('/avatars/shadcn.jpg')) return true;
  return RegExp(
    r'/default-avatar\.(png|jpe?g|webp|svg|gif)(\?.*)?$',
  ).hasMatch(lower);
}

/// 头像缺失、加载中或加载失败时的本地兜底视图。
/// 依据当前明暗主题与 `seed`/`name` 确定性选取背景色调，优先渲染首字符，无可用名称时渲染宠物图标。
class _AvatarFallback extends StatelessWidget {
  const _AvatarFallback({required this.size, this.name, this.seed});

  final double size;
  final String? name;
  final int? seed;

  static const _lightTones = <Color>[
    Color(0xFFEDF0F4),
    Color(0xFFE9EFF8),
    Color(0xFFEDF2F7),
    Color(0xFFEAF0F6),
  ];

  static const _darkTones = <Color>[
    Color(0xFF1C2027),
    Color(0xFF1E2430),
    Color(0xFF1B222C),
    Color(0xFF20252E),
  ];

  /// 按 `seed` 优先、`name` 多项式哈希次之的顺序计算稳定的色板下标，确保同一用户头像底色一致。
  int _toneIndex() {
    if (seed != null && seed! > 0) return seed!.abs() % _lightTones.length;
    final trimmed = name?.trim() ?? '';
    if (trimmed.isNotEmpty) {
      // 使用 31 进制滚动哈希并屏蔽符号位，避免跨平台/负值取模差异
      var hash = 0;
      for (final unit in trimmed.codeUnits) {
        hash = (hash * 31 + unit) & 0x7fffffff;
      }
      return hash % _lightTones.length;
    }
    return 0;
  }

  /// 提取名称首个 Unicode 码点并转为大写作为头像占位字，自动剥离 `@` 句柄前缀。
  String? _initial() {
    final trimmed = name?.trim();
    if (trimmed == null || trimmed.isEmpty) return null;
    final clean = trimmed.startsWith('@') ? trimmed.substring(1) : trimmed;
    if (clean.isEmpty) return null;
    // 通过 runes 读取首个完整码点，防止 Emoji 或增补平面字符被 UTF-16 代理对截断
    final first = String.fromCharCode(clean.runes.first);
    return first.toUpperCase();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final isDark = theme.brightness == Brightness.dark;
    final tones = isDark ? _darkTones : _lightTones;
    final bg = tones[_toneIndex()];
    final fg = theme.colorScheme.onSurface.withValues(alpha: 0.78);
    final initial = _initial();
    return ColoredBox(
      color: bg,
      child: Center(
        child: initial != null
            ? Text(
                initial,
                style: TextStyle(
                  color: fg,
                  fontSize: size * 0.40,
                  fontWeight: FontWeight.w600,
                  height: 1.0,
                ),
              )
            : Icon(
                Icons.pets_rounded,
                size: size * 0.44,
                color: fg.withValues(alpha: 0.72),
              ),
      ),
    );
  }
}

/// 通用圆角网络媒体图片组件，用于帖子配图、灯箱预览与卡片封面。
/// 支持通过 `assetUrlResolverProvider` 解析相对路径、可选 `blurhash` 渐进占位与 `heroTag` 共享元素转场，
/// 当系统启用减弱动效时自动缩短淡入并跳过 `Hero` 动画。
class AppMediaImage extends ConsumerWidget {
  const AppMediaImage({
    super.key,
    required this.url,
    this.width,
    this.height,
    this.borderRadius,
    this.fit = BoxFit.cover,
    this.heroTag,
    this.blurhash,
  });

  final String url;
  final double? width;
  final double? height;
  final BorderRadius? borderRadius;
  final Object? heroTag;
  final BoxFit fit;
  final String? blurhash;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final resolver = ref.watch(assetUrlResolverProvider);
    final resolved = resolver.resolve(url);
    final radius = borderRadius ?? BorderRadius.circular(AppRadius.inner);
    final image = ClipRRect(
      borderRadius: radius,
      child: CachedNetworkImage(
        fadeInDuration: AppMotion.resolve(context, const Duration(milliseconds: 180)),
        imageUrl: resolved,
        width: width,
        height: height,
        fit: fit,
        // 有 BlurHash 时优先渲染模糊预览图，否则回退到主题容器色块占位
        placeholder: (context, _) => blurhash != null
            ? B13BlurHashPlaceholder(
                blurhash: blurhash!,
                width: width,
                height: height,
                fit: fit,
              )
            : Container(
                width: width,
                height: height,
                color: Theme.of(context).colorScheme.surfaceContainerHigh,
              ),
        errorWidget: (context, _, __) => Container(
          width: width,
          height: height,
          color: Theme.of(context).colorScheme.surfaceContainerHigh,
          child: const Icon(Icons.broken_image_outlined),
        ),
      ),
    );
    // 减弱动效模式下禁用 Hero 共享元素飞行过渡，避免视觉眩晕
    return heroTag == null || AppMotion.reduced(context) ? image : Hero(tag: heroTag!, child: image);
  }
}
