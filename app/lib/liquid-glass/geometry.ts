// Liquid Glass v3.2 · MIT — https://github.com/bilalgursen/liquid-glass

import type { GlassLens, GlassView, Rgb } from './types'
import { COHESION, MIRROR } from './optics'

export const lerp =(a: number, b: number, t: number) => a + (b - a) * t
export const clamp = (v: number, a = 0, b = 1) => Math.max(a, Math.min(b, v))
export const smooth = (a: number, b: number, v: number) => {
  const t = clamp((v - a) / (b - a))
  return t * t * (3 - 2 * t)
}
export const mixRgb = (a: Rgb, b: Rgb, t: number): Rgb => [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]
export const rgbCss = (c: Rgb) => `rgb(${Math.round(c[0] * 255)} ${Math.round(c[1] * 255)} ${Math.round(c[2] * 255)})`

const isVisibleColor = (c: string) => !!c && c !== 'transparent' && !/rgba\(.*,\s*0\)$/.test(c) && !/\/\s*0\)$/.test(c)

/** The colour an element sits on: the first ancestor with a painted background. */
export function surfaceColorOf(el: Element | null): string {
  for (let a = el; a; a = a.parentElement) {
    const c = getComputedStyle(a).backgroundColor
    if (isVisibleColor(c)) return c
  }
  return getComputedStyle(document.documentElement).colorScheme.includes('dark') ? 'black' : 'white'
}

/** The lens is designed 120 units tall; every optic below is in those units. */
export const DESIGN_HEIGHT = 120

/** A part of a picture, in its px, the top row first. */
export type Part = { x: number; y: number; w: number; h: number }

export const hostOf = (v: GlassView) => v.canvas.parentElement
/** How much a lens mirrors of its surroundings (see `mirror` in `draw`): only clear glass does. */
export const mirrorOf = (m: GlassLens) => (m.refraction ? m.strength * Math.max(0, m.tune?.mirror ?? 1) * clamp((1 - m.refraction.frost) / 0.4) : 0)
/** How far into the glass the mirrored band goes, how far the rim looks, and how soft the picture is (CSS px; see uMirror.z, uReach and uSoft). */
export const mirrorShapeOf = (m: GlassLens) => {
  const reached = m.reflection ? clamp(m.reflection.height * MIRROR.reach, MIRROR.reachMin, Math.max(MIRROR.reachMin, MIRROR.reachMax)) : 0
  const deep = Math.max(0.01, MIRROR.depth) * Math.max(1, Math.min(m.hx, m.hy, reached || Infinity))
  return { deep, reach: mirrorOf(m) > 0 && m.reflection ? reached : 0, soft: Math.max(0, MIRROR.soft) * reached }
}

/**
 * Where glass with `refraction.part` reads its picture of the page, in device px of its canvas:
 * null where that is not bounded (see `part`), or is most of the canvas anyway.
 * The shader reads the page (`bent` in FRAGMENT) only where the glass covers the pixel, within
 * under 1.5 CSS px of its edge, at `uCenter + local / (uMag·h + 1)`, pushed `refract·(1 + 0.35
 * uDisp)` design units at most, and down the mip levels to max(blurCenter, blurEdge) +
 * uBlurShift: a reading of level k and its neighbours come from within 2^(k+2) px of level 0,
 * on canvases of odd sizes too. The part is rounded out to PART.grain px, so that the canvas it
 * is copied into (which only grows) reaches its size in a few steps.
 */
const PART = { grain: 32, most: 0.85 }
export const partOf = (v: GlassView, m: GlassLens, dpr: number, devW: number, devH: number, skip: number, nears: ReadonlyMap<GlassView, number[]>): Part | null => {
  const r = m.refraction
  if (!r?.part || skip || (r.blur ?? 0) > 0 || (r.radial ?? 0) > 0 || (r.bezel && r.bezel.depth > 0) || r.magnify <= -1) return null
  if (m.blob || (m.droplet && m.droplet.r > 0) || m.droplets?.length) return null
  if (v.button === true && COHESION.on && nears.get(v)?.length) return null
  const unit = m.unit
  const s = r.magnify >= 0 ? 1 : 1 / (1 + r.magnify)
  const hx = Math.max(m.hx, unit / 2) + 2
  const hy = Math.max(m.hy, unit / 2) + 2
  const push = Math.abs(r.refract) * (1 + 0.35 * Math.abs(r.dispersion)) * unit
  const lod = Math.max(r.blurCenter, r.blurEdge) + Math.log2(Math.max((unit * dpr) / 2.27, 1e-3))
  const reach = 2 ** (Math.ceil(Math.max(lod, 0)) + 2) + 4
  // (A reading past the canvas is one of its edge.)
  const span = (lo: number, hi: number, size: number): [number, number] => {
    const from = Math.max(0, Math.floor(clamp(lo * dpr, 0, size) - reach))
    const to = Math.min(size, Math.ceil(clamp(hi * dpr, 0, size) + reach))
    const length = Math.min(size, Math.ceil((to - from) / PART.grain) * PART.grain)
    return [Math.max(0, Math.min(from, size - length)), length]
  }
  const [x, w] = span(m.cx + Math.min(0, s * (m.bodyX - hx)) - push, m.cx + Math.max(0, s * (m.bodyX + hx)) + push, devW)
  const [y, h] = span(m.cy - s * hy - push, m.cy + s * hy + push, devH)
  return w * h < PART.most * devW * devH ? { x, y, w, h } : null
}
/** The texture holds all of what the glass reads (a part of the picture, or all of it). */
export const holds = (held: Part | null, part: Part | null) =>
  !held || (!!part && held.x <= part.x && held.y <= part.y && held.x + held.w >= part.x + part.w && held.y + held.h >= part.y + part.h)

/**
 * Where a frame of the glass is anything but empty, in device px of its canvas (the top row
 * first): the body and the shadow it casts. Null: all of the canvas, or most of it anyway.
 * Past the body's edge (under two device px of it, where the edge is smoothed) the shader writes
 * the shadow alone, and the shadow is nothing where the body is further off than it reaches: its
 * near part ends `shadowSoftness` design units from the body moved down by `shadowOffset`, its
 * far part 1.5 × that from the body moved down by 1.6 × that (`near` and `far` in FRAGMENT; a
 * rounded box is never nearer than the box around it). So only that much of the canvas is asked
 * of the GPU and copied out: on a canvas much larger than its glass (a thumb that travels along
 * a track) the rest was worked out pixel by pixel to come out empty.
 * Not bounded this way: a halo (light past the edge), a blob or droplets (more than the body),
 * glass melted into another.
 */
const SHOWN = { pad: 3, most: 0.85 }
type Shown = { x: number; y: number; w: number; h: number }
export const shownOf = (m: GlassLens, dpr: number, devW: number, devH: number, melted: number, halo: boolean): Shown | null => {
  if (melted || halo || m.blob || (m.droplet && m.droplet.r > 0) || m.droplets?.length) return null
  const unit = m.unit
  // (Design units, as the shader has them: uHalf, uShadowSoft, uShadowOffset.)
  const hx = Math.max(m.hx / unit, 0.5)
  const hy = Math.max(m.hy / unit, 0.5)
  let side = hx
  let up = hy
  let down = hy
  if (m.shadow * m.strength > 0) {
    const soft = m.shadowSoftness
    const off = m.shadowOffset
    if (!(soft > 0) || !Number.isFinite(off)) return null
    side = hx + 1.5 * soft
    up = hy + Math.max(0, soft - off, 1.5 * soft - 1.6 * off)
    down = hy + Math.max(0, soft + off, 1.5 * soft + 1.6 * off)
  }
  const k = unit * dpr
  const cx = (m.cx + m.bodyX) / unit
  const cy = m.cy / unit
  const x0 = Math.max(0, Math.floor((cx - side) * k) - SHOWN.pad)
  const x1 = Math.min(devW, Math.ceil((cx + side) * k) + SHOWN.pad)
  const y0 = Math.max(0, Math.floor((cy - up) * k) - SHOWN.pad)
  const y1 = Math.min(devH, Math.ceil((cy + down) * k) + SHOWN.pad)
  if (!(x1 > x0 && y1 > y0)) return null
  return (x1 - x0) * (y1 - y0) < SHOWN.most * devW * devH ? { x: x0, y: y0, w: x1 - x0, h: y1 - y0 } : null
}
