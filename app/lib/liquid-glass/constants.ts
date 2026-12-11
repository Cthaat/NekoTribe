import { TEMPO_CSS, type Rgb } from './engine';

export type GlassMaterial = 'clear' | 'tinted';
export type GlassDroplet = 'none' | 'apart' | 'merged';
export type LiquidGlassPreset = 'dock' | 'island' | 'popover' | 'button' | 'pill';

export type GlassOptics = {
  tintColor?: string;
  borderColor?: string;
  borderAlpha?: number;
  borderWidth?: number;
  outlineColor?: string;
  outlineAlpha?: number;
  outlineWidth?: number;
  frostMix?: number;
  frostEdge?: number;
  saturation?: number;
  clearBlur?: number;
  clearBlurEdge?: number;
  refraction?: number;
  bendMode?: 'edge' | 'radial' | 'bezel';
  bendDepth?: number;
  bendCurve?: number;
  bevel?: number;
  zoom?: number;
  rimShine?: number;
  dispersion?: number;
  magnify?: number;
  light?: number;
  cursorLight?: boolean;
  rim?: number;
  rimWidth?: number;
  fresnel?: number;
  inner?: number;
  reflection?: number;
  caustic?: number;
  mirror?: number;
  shadow?: number;
  shadowSoftness?: number;
  shadowOffset?: number;
  shadowFlush?: boolean;
  dark?: {
    tintColor?: string;
    tint?: number;
    borderColor?: string;
    borderAlpha?: number;
    outlineColor?: string;
    outlineAlpha?: number;
  };
};

export interface LiquidGlassPresetConfig {
  material: GlassMaterial;
  tint: number;
  blur: number;
  optics: GlassOptics;
}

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

export const CARD_DARK_OPTICS = {
  tintColor: '#282828',
  tint: 0.62,
  borderColor: '#ffffff',
  borderAlpha: 0.45,
  outlineColor: '#000000',
  outlineAlpha: 0.17,
} as const;

export const CARD_SHADOW =
  '0 16.5px 36px rgba(0, 0, 0, 0.08), 0 26.4px 55.9px rgba(0, 0, 0, 0.08)';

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

export function readGlassIntensity(): 'standard' | 'subtle' {
  if (typeof document === 'undefined') return 'standard';
  return document.documentElement.dataset.glassIntensity === 'subtle' ? 'subtle' : 'standard';
}

export function prefersReducedTransparency(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-transparency: reduce)').matches;
}

export function surfaceLuminance(rgb: Rgb): number {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}
