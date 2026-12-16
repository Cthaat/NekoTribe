// Liquid Glass 片段着色器缓存层：负责按平台能力检测并单次异步加载 `shaders/liquid_glass.frag`，
// 为全局多个 `LiquidGlassSurface` 实例共享已编译的 `ui.FragmentProgram`，在不支持着色器滤镜的运行时优雅返回 `null` 触发模糊降级。

import 'dart:ui' as ui;

import 'package:flutter/foundation.dart';

/// Liquid Glass 折射着色器的全局进程级缓存（纯静态命名空间，禁止实例化）。
abstract final class LiquidGlassShaderCache {
  /// 片段着色器在 Flutter Asset Bundle 中的声明路径。
  static const asset = 'shaders/liquid_glass.frag';

  // 缓存首次触发加载的 Future，避免同一帧内多个玻璃组件并发重复解码与编译着色器。
  static Future<ui.FragmentProgram?>? _program;

  /// 判断当前运行环境是否支持基于片段着色器的背板 `ImageFilter.shader`：
  /// 排除 Web 端并检查底层渲染引擎（如 Impeller）的着色器滤镜能力标志。
  static bool get isSupported =>
      !kIsWeb && ui.ImageFilter.isShaderFilterSupported;

  /// 惰性加载并缓存 `FragmentProgram`；重复调用复用同一个 Future 实例。
  static Future<ui.FragmentProgram?> load() => _program ??= _load();

  /// 执行实际着色器加载：不支持时返回 `null` 交由调用方走模糊降级，其余异常上报后重抛。
  static Future<ui.FragmentProgram?> _load() async {
    // 平台或渲染后端不支持时直接短路，避免无意义的资产加载尝试。
    if (!isSupported) return null;
    try {
      return await ui.FragmentProgram.fromAsset(asset);
    } on UnsupportedError {
      // 运行时降级兜底（如部分 Skia 后端在实例化阶段抛出 UnsupportedError）。
      return null;
    } catch (error, stack) {
      // 资产缺失或着色器编译失败属于集成异常，主动向全局错误通道上报并继续向上抛出。
      FlutterError.reportError(
        FlutterErrorDetails(
          exception: error,
          stack: stack,
          library: 'liquid glass',
          context: ErrorDescription('while loading $asset'),
        ),
      );
      rethrow;
    }
  }
}
