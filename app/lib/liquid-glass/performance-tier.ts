// Liquid Glass v3.2 · MIT — https://github.com/bilalgursen/liquid-glass

import type { GlassLens } from './types'
import { clamp } from './geometry'

// Keep the MediaQueryList live so changes are picked up by the next frame.
export const reducedMotionQuery = () => window.matchMedia('(prefers-reduced-motion: reduce)')
export const deviceScale = (ratio: number) => Math.min(ratio || 1, 2)

export const LAYER_SIZES = 12
/** Texels per CSS px of that picture: it is only ever seen blurred. */
export const AROUND_SCALE = 0.5
/** It is taken again this often, at most (ms). */
export const AROUND_EVERY = 400
/**
 * While something on the page moves or is lit, a picture already taken is kept, at most this long
 * (ms), and taken again once all is still: taken half way, it would keep a neighbour lit by a
 * press after its light has gone (until something took it again). `live` glass does not wait.
 */
export const AROUND_WAIT = 2000
/** The page behind a still lens is read again this often while only the light moves (ms). */
export const REPAINT_EVERY = 120

/**
 * Glass frosted all over shows nothing of the page sharper than its frost: every reading of the
 * page is at mip level log2(0.8 × the frost's softness in device px) − 0.5 or above (frosted in
 * FRAGMENT). The levels beneath that are never read. So the page is painted that many halvings
 * smaller to begin with, `most` at most, and the shader reads it that many levels lower
 * (uBackSkip): a quarter or a sixteenth of the pixels to paint, upload and build mipmaps from,
 * on every frame of live glass. Glass that shows the page sharp anywhere (no frost, a frost
 * mixed with the sharp bend, a blob with a glass of its own) keeps the full picture.
 */
const BACK_SKIP = { most: 2 }
export const backSkipOf = (m: GlassLens, dpr: number) => {
  const r = m.refraction
  if (!r || m.blob?.material || clamp(r.blurMix ?? 1) < 1) return 0
  const soft = Math.max(0, r.blur ?? 0) * Math.min(1, Math.max(0.05, m.tune?.frostEdge ?? 1)) * dpr
  return soft > 0 ? clamp(Math.floor(Math.log2(soft * 0.8) - 0.5), 0, BACK_SKIP.most) : 0
}

/**
 * The frost's own pass. Frost is 32 readings of the page for every pixel of the glass, most of
 * what the GPU does for a frosted card. From `area` device px of glass up, and where the frost
 * is at least `sigma` device px soft, it is first worked out into a picture a fraction of the
 * size: one texel for every (its softness ÷ `texel`) px each way, `most` at most, since a frost
 * that soft has nothing finer to show. The glass then reads that picture, except along its rim
 * (frostDeep in FRAGMENT). Smaller glass gains nothing from a second pass and keeps the one.
 * Measured on the same cards drawn both ways, the two pictures differ by 5 levels in 255 at
 * most, and by more than 1 on fewer than one pixel in a thousand. A blob with a glass of its own (a surface that opens)
 * frosts by a different amount at every point, and keeps the one pass too.
 */
const FROST_PASS = { area: 150_000, sigma: 5, texel: 2.5, most: 3 }
export const frostTexel = (m: GlassLens, dpr: number, sigma: number) =>
  sigma >= FROST_PASS.sigma && 4 * m.hx * m.hy * dpr * dpr >= FROST_PASS.area ? Math.min(FROST_PASS.most, Math.floor(sigma / FROST_PASS.texel)) : 0
