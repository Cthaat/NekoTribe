// Liquid Glass v3.2 · MIT — https://github.com/bilalgursen/liquid-glass

/** Damped spring. `omega` = speed (rad/s), `zeta` = damping ratio (< 1 bounces). Returns true while moving. */
export type Spring = { x: number; v: number }
export function stepSpring(s: Spring, target: number, { omega, zeta }: { omega: number; zeta: number }, dt: number) {
  const d = s.x - target
  if (zeta > 0.9995) {
    const b = s.v + omega * d
    const e = Math.exp(-omega * dt)
    s.x = target + (d + b * dt) * e
    s.v = (s.v - omega * b * dt) * e
  } else {
    const wd = omega * Math.sqrt(1 - zeta * zeta)
    const b = (s.v + zeta * omega * d) / wd
    const e = Math.exp(-zeta * omega * dt)
    const cos = Math.cos(wd * dt)
    const sin = Math.sin(wd * dt)
    const x = (d * cos + b * sin) * e
    s.x = target + x
    s.v = e * wd * (b * cos - d * sin) - zeta * omega * x
  }
  // Thresholds scale with the target so pixel springs do not idle on an invisible tail.
  const scale = Math.max(1, Math.abs(target))
  const settled = Math.abs(s.x - target) < 5e-4 * scale && Math.abs(s.v) < 0.005 * scale
  if (settled) {
    s.x = target
    s.v = 0
  }
  return !settled
}

/** Every spring the kit uses. Hover width/height bounce out of phase: the glass wobbles like a drop. */
export const SPRINGS = {
  press: { omega: 16, zeta: 0.6 },
  hoverX: { omega: 17, zeta: 0.42 },
  hoverY: { omega: 12, zeta: 0.34 },
  /** A droplet separating from the body: slow, one small overshoot. */
  dropletOut: { omega: 5, zeta: 0.72 },
  /** The droplet melting back in (pointer leaves or presses). */
  dropletIn: { omega: 13, zeta: 0.7 },
  /** A row of droplets budding off (BUD): the body pulling back, a droplet on its way out, and all of it going back in. */
  budBody: { omega: 9, zeta: 0.6 },
  budOut: { omega: 10.8, zeta: 0.75 },
  budIn: { omega: 31.46, zeta: 1 },
  /** A lens sliding to the newly selected option. */
  slide: { omega: 14, zeta: 0.75 },
  /** A dragged lens following the finger. */
  drag: { omega: 40, zeta: 0.999 },
} as const

/**
 * Glass that a held pointer pulls after itself: press it, drag away, and it follows a little way
 * through a rubber band, stretches along the pull and thins across it, then swings back like gel
 * when let go. It is for buttons: the engine does it for glass whose view says `pull: true`
 * (GlassLayer does, so Button, Action Button and Button Group; `pull={false}` there keeps one in
 * its place), the innermost one under the press, by moving and stretching its host (CSS
 * `translate` and `scale`, content included). The control of a surface that opens (GlassPopup:
 * Select, Dropdown Menu, Popover, Menu) is a button too while it is shut, and opens when the press
 * is let go on it. No other glass is pulled, and `on: false` here turns it off everywhere. The motion and its numbers are those of Glass HQ's liquid-glass 0.0.2 (MIT,
 * https://github.com/Glass-HQ/liquid-glass). Read on every frame: do not tune them casually.
 */
export const PULL = {
  on: true,
  /**
   * Glass whose longer side is at most this (px) is small: it follows the pointer from the point
   * it was pressed at. Larger glass moves only once the pointer is past its edge, by how far past.
   */
  smallUntil: 72,
  /** The furthest the pull moves small glass, px: `smallReach + smallReachPerPx × its longer side`. */
  smallReach: 4,
  smallReachPerPx: 0.15,
  /** The same for larger glass, `reachMax` at most. */
  reach: 3,
  reachPerPx: 0.04,
  reachMax: 10,
  /** How fast the band stiffens: 0.55 is a scroll view's. */
  resistance: 0.55,
  /** Following the pointer takes `follow + followPerPx × the longer side` seconds, without bounce (larger glass is heavier). */
  follow: 0.18,
  followPerPx: 5e-4,
  /** Let go: back to rest in about `release` seconds, overshooting like gel (`releaseBounce`: 0 = none, towards 1 = more). */
  release: 0.5,
  releaseBounce: 0.42,
  /**
   * The stretch along one axis: `stretch × the pull ÷ the glass's size that way`, plus
   * `stretchPerSpeed ×` the pull's own speed and `stretchPerDrift ×` the speed the glass's place
   * on the page moves at (px/s). Small glass stretches by `smallStretchMax` at most, larger by
   * `stretchMax`. Across, the glass thins by the square root of the stretch.
   */
  stretch: 0.5,
  stretchPerSpeed: 7e-5,
  stretchPerDrift: 5e-5,
  smallStretchMax: 0.2,
  stretchMax: 0.12,
  /** The drift speed is smoothed in at this rate while held, and dies out at `driftOut` (per second). */
  driftIn: 12,
  driftOut: 10,
}

/** A rubber band: a short pull follows almost one to one, a long one nears `limit` and never reaches it. */
export function rubberBand(offset: number, limit: number, resistance = 0.55) {
  if (!(limit > 0)) return 0
  return Math.sign(offset) * limit * (1 - 1 / ((Math.abs(offset) * resistance) / limit + 1))
}
