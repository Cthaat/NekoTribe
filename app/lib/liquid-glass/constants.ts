/**
 * Liquid Glass 视觉预设、光学参数契约、宿主样式表及辅助检测工具。
 *
 * 职责与交互：
 * - 向上游 Vue 液态玻璃组件提供统一的表面预设（`SURFACE_OPTICS`）和光学配置类型（`GlassOptics`）；
 * - 复用下游 `engine.ts` 导出的节奏样式（`TEMPO_CSS`）与颜色类型（`Rgb`），组装可注入的全局样式 `GLASS_CSS`；
 * - 提供 SSR 安全的强度读取、降低透明度无障碍偏好检测以及相对亮度计算函数。
 */
import { TEMPO_CSS, type Rgb } from './engine';

/** 玻璃材质类型：`clear` 折射下方页面纹理，`tinted` 以纯着色玻璃呈现（不采样背景像素）。 */
export type GlassMaterial = 'clear' | 'tinted';
/** 水滴分离/融合交互状态：无水滴、分离态、已融合态。 */
export type GlassDroplet = 'none' | 'apart' | 'merged';
/** 预定义的五类液态玻璃交互载体，各自对应不同的折射强度、模糊与边框光学参数。 */
export type LiquidGlassPreset = 'dock' | 'island' | 'popover' | 'button' | 'pill';

/**
 * 单个玻璃表面的细粒度光学与阴影参数集合（全部可选，缺省时回落到预设或引擎默认值）。
 * 按功能分为染色/边框/外轮廓、磨砂与饱和度、折射模式与色散、光照/边缘镜面反射、投影以及深色主题局部覆写。
 */
export type GlassOptics = {
  /** 玻璃主体染色及内边框样式配置 */
  tintColor?: string;
  borderColor?: string;
  borderAlpha?: number;
  borderWidth?: number;
  /** 贴合玻璃最外缘的二次外轮廓线配置（内边框将退至其内侧） */
  outlineColor?: string;
  outlineAlpha?: number;
  outlineWidth?: number;
  /** 磨砂混合度、边缘磨砂倍率、透视饱和度及透明态中心/边缘模糊 */
  frostMix?: number;
  frostEdge?: number;
  saturation?: number;
  clearBlur?: number;
  clearBlurEdge?: number;
  /** 折射形变参数：支持边缘折射（edge）、卡片径向折射（radial）与倒角折射（bezel）三种光学模型 */
  refraction?: number;
  bendMode?: 'edge' | 'radial' | 'bezel';
  bendDepth?: number;
  bendCurve?: number;
  bevel?: number;
  zoom?: number;
  rimShine?: number;
  dispersion?: number;
  magnify?: number;
  /** 光照强度、光标追随高光、边缘光、菲涅耳、内阴影、顶反光、底部焦散与周边镜面反射倍率 */
  light?: number;
  cursorLight?: boolean;
  rim?: number;
  rimWidth?: number;
  fresnel?: number;
  inner?: number;
  reflection?: number;
  caustic?: number;
  mirror?: number;
  /** WebGL 投影强度、柔化、纵向偏移及是否紧贴玻璃边缘起算 */
  shadow?: number;
  shadowSoftness?: number;
  shadowOffset?: number;
  shadowFlush?: boolean;
  /** 深色主题下覆盖浅色默认值的局部染色与描边配置 */
  dark?: {
    tintColor?: string;
    tint?: number;
    borderColor?: string;
    borderAlpha?: number;
    outlineColor?: string;
    outlineAlpha?: number;
  };
};

/** 单个预设表面完整配置，打包材质、基础染色覆盖率、磨砂模糊半径（CSS px）和光学细项。 */
export interface LiquidGlassPresetConfig {
  material: GlassMaterial;
  tint: number;
  blur: number;
  optics: GlassOptics;
}

/**
 * 卡片级玻璃的基础光学预设（如弹层与大面积容器）：
 * 采用径向边缘弯折、关闭色散/光标高光与 WebGL 内置阴影，由外层 CSS `CARD_SHADOW` 承担柔和投影以降低大片元开销。
 */
export const CARD_OPTICS: GlassOptics = {
  bendMode: 'radial',
  borderColor: '#000000',
  borderAlpha: 0,
  borderWidth: 0.95,
  outlineColor: '#000000',
  outlineAlpha: 0,
  outlineWidth: 0.1,
  frostMix: 1,
  frostEdge: 1,
  saturation: 1.5,
  refraction: 1,
  bendDepth: 0.7,
  bendCurve: 12,
  dispersion: 0,
  magnify: 0,
  light: 0,
  cursorLight: false,
  shadow: 0,
};

/** 深色模式下卡片级玻璃的默认染色与高对比度描边覆写参数。 */
export const CARD_DARK_OPTICS = {
  tintColor: '#282828',
  tint: 0.62,
  borderColor: '#ffffff',
  borderAlpha: 0.45,
  outlineColor: '#000000',
  outlineAlpha: 0.17,
} as const;

/** 卡片类玻璃表面搭配使用的双层扩散 CSS 投影（当 WebGL 阴影置零时维持层次感）。 */
export const CARD_SHADOW =
  '0 16.5px 36px rgba(0, 0, 0, 0.08), 0 26.4px 55.9px rgba(0, 0, 0, 0.08)';

/**
 * 五种液态玻璃载体的默认预设表：
 * - `dock` / `island` / `button`：采用透明折射材质 + 色散 + 光标追随边缘光；
 * - `popover`：继承 `CARD_OPTICS` 径向折射并提高底色遮盖以保障浮层文字可读性；
 * - `pill`：采用着色材质 + 轻量阴影，适用于小尺寸胶囊标签与高亮滑块。
 */
export const SURFACE_OPTICS: Record<LiquidGlassPreset, LiquidGlassPresetConfig> = {
  dock: {
    material: 'clear',
    tint: 0.46,
    blur: 12,
    optics: {
      borderColor: '#ffffff',
      borderAlpha: 0.68,
      borderWidth: 1,
      saturation: 1.75,
      refraction: 1.05,
      dispersion: 0.16,
      cursorLight: true,
      dark: {
        tintColor: '#12161d',
        tint: 0.44,
        borderColor: '#ffffff',
        borderAlpha: 0.34,
        outlineColor: '#000000',
        outlineAlpha: 0.2,
      },
    },
  },
  island: {
    material: 'clear',
    tint: 0.56,
    blur: 10,
    optics: {
      borderColor: '#ffffff',
      borderAlpha: 0.72,
      borderWidth: 1,
      saturation: 1.65,
      refraction: 1,
      dispersion: 0.14,
      cursorLight: true,
      dark: {
        tintColor: '#12161d',
        tint: 0.46,
        borderColor: '#ffffff',
        borderAlpha: 0.32,
      },
    },
  },
  popover: {
    material: 'clear',
    tint: 0.78,
    blur: 12,
    optics: {
      ...CARD_OPTICS,
      bendDepth: 0.65,
      bendCurve: 10,
      saturation: 1.55,
      refraction: 0.9,
      dark: {
        tintColor: '#1a1e26',
        tint: 0.66,
        borderColor: '#ffffff',
        borderAlpha: 0.38,
        outlineColor: '#000000',
        outlineAlpha: 0.18,
      },
    },
  },
  button: {
    material: 'clear',
    tint: 0.5,
    blur: 6,
    optics: {
      borderColor: '#ffffff',
      borderAlpha: 0.7,
      borderWidth: 0.9,
      saturation: 1.65,
      refraction: 1,
      dispersion: 0.14,
      cursorLight: true,
      dark: {
        tintColor: '#1a1e26',
        tint: 0.44,
        borderColor: '#ffffff',
        borderAlpha: 0.32,
      },
    },
  },
  pill: {
    material: 'tinted',
    tint: 0.65,
    blur: 4,
    optics: {
      saturation: 1.4,
      refraction: 0.85,
      shadow: 0.35,
      cursorLight: true,
    },
  },
};

/**
 * 注入到文档中的液态玻璃全局辅助样式表：
 * - 引入 `TEMPO_CSS` 定义的动效时长与缓动变量；
 * - 为 `[data-glass-host]` 建立独立层叠上下文（`isolation: isolate`）；
 * - 在首帧 WebGL 渲染就绪（`[data-glass-ready]`）后清空宿主原有背景/边框/backdrop-filter 并隐藏降级层 `[data-glass-fallback]`；
 * - 定义跑马灯、文本切换、逐字浮现、描边绘制及旋转动画，并在 `prefers-reduced-motion: reduce` 下降级为轻淡入或呼吸态。
 */
export const GLASS_CSS = `
${TEMPO_CSS}
@layer components{:where([data-glass-host]){position:relative;isolation:isolate}}
[data-glass-host],[data-glass-anchor]{-webkit-tap-highlight-color:transparent}
[data-glass-host][data-glass-ready]{background:transparent!important;border-color:transparent!important;box-shadow:none!important;-webkit-backdrop-filter:none!important;backdrop-filter:none!important}
@keyframes glass-marquee{to{transform:translateX(-50%)}}
[data-glass-marquee]{animation:glass-marquee var(--glass-marquee-duration,5s) linear infinite}
@keyframes glass-in{from{opacity:0;filter:blur(3px);transform:translateY(4px)}}
[data-glass-in]{animation:glass-in var(--glass-swap-time,.38s) var(--glass-swap-ease,cubic-bezier(.2,.8,.2,1)) both}
@keyframes glass-letter{from{opacity:0;filter:blur(10px) brightness(0)}}
[data-glass-letter]{animation:glass-letter var(--glass-letter-time,.4s) var(--glass-letter-ease,ease-out) both;animation-delay:calc(var(--glass-c,0) * .01s)}
@keyframes glass-draw{from{stroke-dashoffset:25}}
[data-glass-draw]{stroke-dasharray:25;animation:glass-draw .42s cubic-bezier(.65,0,.35,1) .12s both}
@keyframes glass-spin{to{transform:rotate(1turn)}}
[data-glass-spin]{animation:glass-spin .8s linear infinite}
[data-glass-ready] [data-glass-fallback]{visibility:hidden}
[data-glass-ready] [data-glass-fallback] [data-glass-marquee]{animation:none}
@keyframes glass-fade{from{opacity:0}}
@keyframes glass-breathe{50%{opacity:.35}}
@media (prefers-reduced-motion:reduce){[data-glass-marquee],[data-glass-draw]{animation:none}[data-glass-in],[data-glass-letter]{animation:glass-fade .15s ease-out both}[data-glass-spin]{animation:glass-breathe 1.6s ease-in-out infinite}}
`;

/**
 * 读取根元素 `<html data-glass-intensity>` 指定的玻璃质感强度；
 * SSR 环境或未显式设置为 `'subtle'` 时默认返回 `'standard'`。
 */
export function readGlassIntensity(): 'standard' | 'subtle' {
  if (typeof document === 'undefined') return 'standard';
  return document.documentElement.dataset.glassIntensity === 'subtle' ? 'subtle' : 'standard';
}

/**
 * 检测操作系统是否开启“降低透明度”无障碍偏好（SSR 安全）；
 * 返回 `true` 时上层组件可退化为高不透明实体表面以保障对比度。
 */
export function prefersReducedTransparency(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-transparency: reduce)').matches;
}

/**
 * 按 Rec. 709 相对亮度公式计算归一化线性/sRGB 颜色的感知亮度（范围 0~1），
 * 用于判断玻璃所在页面底色偏亮或偏暗并自适应调整反光与染色强度。
 */
export function surfaceLuminance(rgb: Rgb): number {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}
