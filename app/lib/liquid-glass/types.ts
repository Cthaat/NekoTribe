// Liquid Glass v3.2 · MIT — https://github.com/bilalgursen/liquid-glass

export type Rgb = [number, number, number]
export type Rgba = [number, number, number, number]

/** One frame of one glass shape. Lengths in CSS px; origin = the canvas's top-left. */
export type GlassLens = {
  /** Canvas position inside its positioned parent, and its size. */
  left: number
  top: number
  width: number
  height: number
  /** CSS px per design unit (the shading is designed for a 120-unit-tall lens). */
  unit: number
  /** Body centre and half size. */
  cx: number
  cy: number
  hx: number
  hy: number
  radius: number
  /** The radius of each corner where they differ: top left, top right, bottom right, bottom left (CSS px). Omit it and all four are `radius`. */
  corners?: [number, number, number, number]
  /** Horizontal shift of the body (it pulls back while a droplet separates). */
  bodyX: number
  /** Separated droplet: centre x relative to the lens centre, radius, gooey bridge softness. */
  droplet?: { x: number; r: number; k: number }
  /**
   * More droplets, four at most, each melted into the shape before it (the body, then the
   * droplets listed earlier), so a row of them buds off as one chain (see BUD): centre relative
   * to the lens centre, radius and gooey bridge softness, in CSS px.
   */
  droplets?: { x: number; y: number; r: number; k: number }[]
  /**
   * A second rounded box melted into the body, in any direction: centre relative to the body's
   * centre, half size, corner radius and gooey bridge softness (all CSS px). Omit it and the
   * shape is exactly the body (and droplet) alone.
   */
  blob?: {
    x: number
    y: number
    hx: number
    hy: number
    r: number
    k: number
    /** Gathers the bridge around one point: the softness falls off from `x` (relative to the body's centre) over `w` px, so a thinning bridge narrows into a neck there. */
    neck?: { x: number; w: number }
    /** Fades the softness out towards the body's far edge: `amount` 0–1 (0 = none), recovering over `reach` × the body's height from that edge. */
    fade?: { amount: number; reach: number }
    /**
     * The blob's own glass, when it is not the body's: tint cover (0–1), frost in CSS px, the
     * bend's falloff and depth (as `tune.bendCurve` / `tune.bendDepth`) and a rim line
     * (opacity, width in CSS px). It casts no shadow then, and the two glasses melt at the neck.
     * `color` is its tint colour (left out: the body's `color`), `saturation` how vivid what
     * shows through it is (left out: the lens's own) and `borderShade` the line's grey, from
     * 0 black to 1 white (left out: white).
     */
    material?: { frost: number; blur: number; bendCurve: number; bendDepth: number; borderAlpha: number; borderWidth: number; color?: Rgb; saturation?: number; borderShade?: number }
  }
  /** Bevel width (design units). */
  bevel: number
  /**
   * Width of the band that bends the backdrop (design units), when it must not follow
   * the bevel: a lens with square corners keeps its bevel within the corner radius but
   * still bends as deep as a pill. Omit for the default, `bevel × 0.35`.
   */
  band?: number
  shadow: number
  shadowSoftness: number
  shadowOffset: number
  /** `true`: the drop shadow begins right at the glass's edge. Left out, it comes up a little way off the edge, as the kit's buttons cast it. */
  shadowFlush?: boolean
  /** 0 = flat liquid (no light or shadow), 1 = full glass lighting. */
  strength: number
  color: Rgb
  surface: Rgb
  /** How much the rim thins towards the surface colour (tinted glass). */
  edgeClear: number
  border?: Rgb
  /** Opacity of the border line (0–1, default 1). */
  borderAlpha?: number
  /** Width of the border line in CSS px (default 1). */
  borderWidth?: number
  /** An outline: a second flat line on the very edge of the glass, `width` CSS px wide. The border line, if any, then lies just inside it. */
  outline?: { color: Rgb; alpha: number; width: number }
  /** Textured lens: paints what lies beneath and bends it. */
  refraction?: {
    /**
     * Return `false` when both layers came out exactly as the last time, colours included: they
     * are not uploaded again, not even on a frame that re-read sizes and colours.
     * A painter that declares only `back` has no front layer (none is cleared or uploaded).
     */
    paint: (back: CanvasRenderingContext2D, front: CanvasRenderingContext2D) => void | boolean
    refract: number
    magnify: number
    dispersion: number
    blurCenter: number
    blurEdge: number
    /** 1 = frosted (flat `color`), 0 = perfectly clear. */
    frost: number
    /** Frosted blur of the backdrop: a gaussian deviation in CSS px, like CSS `blur()`. 0 or omitted = sharp. */
    blur?: number
    /** How much of the frost shows over the sharp bend (0–1, default 1). */
    blurMix?: number
    /**
     * Radial bend, as the old SVG card drew it: each point near the rim looks towards the
     * centre, by this fraction of the viewport (0.065 there), falling off as (1 − d/half)^bendCurve,
     * and the frost blurs the bent picture. `refract`, `magnify` and the bend band are then unused.
     */
    radial?: number
    /**
     * Bezel bend, as Glisse's glass bends a picture (github.com/0kzh/glisse, MIT): a point a share
     * x of the bevel's width in from the edge shows what lies `bend × (1 − √((2 − x) x))` further
     * in, along the way in from the rim. `depth` is the bevel's width and `bend` the pull at the
     * very edge, both in CSS px (a bevel as wide as half the glass is a dome: a lens; a negative
     * bend pulls outwards). `zoom` magnifies about the centre (1 = not at all). `split` is how far
     * apart the colours are read along the bend, as a share of it (Glisse: 0.2 × its dispersion).
     * `shine` is the light on the rim, 0–1: a white line 1.2px wide, lit from the upper left and,
     * as its echo, the lower right. `refract`, `magnify`, `radial` and the bend band are then unused.
     */
    bezel?: { depth: number; bend: number; zoom?: number; split?: number; shine?: number }
    /**
     * Glass that travels over a page changing under it (a slide's thumb over its track): the
     * painter paints all of it on every frame, and the glass reads only what lies under its body,
     * bent `refract` at most, and as far again as its blur gathers. Only that part of the
     * picture is uploaded; the rest of the texture keeps what it last held, which the glass never
     * reads (and once it would, the whole picture is painted again). Glass whose reading that does
     * not bound (a bezel, a radial bend, a frost, a blob or droplets, glass melted into another)
     * uploads its whole picture as before.
     */
    part?: boolean
  }
  /**
   * What the rim mirrors, while the glass is clear: the page around it (see MIRROR). `paint` draws it into a context
   * whose origin is the canvas's top-left (one unit = one CSS px), `reach` CSS px past the canvas
   * on every side; leave the glass itself out. `height` is the glass's own height at rest, in CSS
   * px: the rim looks about that far. A neighbour brighter or more colourful than the surface
   * shows on the rim that faces it, and the rim light's far side takes its colour. Without it the
   * glass mirrors the surface colour alone, which shows nothing. The picture is small and taken
   * rarely: when sizes and colours are re-read and when the canvas changes size, a few times a
   * second at most. `live` takes it again while the glass moves, too.
   */
  reflection?: { paint: (around: CanvasRenderingContext2D, reach: number) => void; height: number; live?: boolean }
  /** Fine-tuning of the look. Every field defaults to the kit's own value, noted in brackets. */
  tune?: {
    /** × rim light [1] and × its line's thickness [1]. */
    rim?: number
    rimWidth?: number
    /** × fresnel glow on the lit side [1], × inner shading [1], × top reflection [1], × warm caustic [1]. */
    fresnel?: number
    inner?: number
    reflection?: number
    caustic?: number
    /** × what the rim of clear glass mirrors of its surroundings [1] (see `reflection` above; 0 = nothing). */
    mirror?: number
    /** Falloff of the bend from the rim inwards, an exponent [1.6]; × how far in it reaches [1]. */
    bendCurve?: number
    bendDepth?: number
    /** Saturation of what shows through [1]; × the frost at the rim [1]. */
    saturation?: number
    frostEdge?: number
  }
  /** Rim light leans towards the cursor. */
  cursorLight: boolean
  /**
   * Light let into the glass at one point (a press): centre relative to the body's centre and
   * reach, in CSS px, and how strong (0 = none; see GLOW). It brightens all the glass near it alike, a melted blob
   * included, unless `blob` says how much of it the blob takes (0–1; 0 keeps the light to the body). `halo` lets it
   * spill past one edge, the body's or the blob's (0–1, how much): there
   * it brightens the page's colour the same way. Without it nothing shows outside the glass.
   */
  glow?: { x: number; y: number; r: number; amount: number; blob?: number; halo?: { around: 'body' | 'blob'; amount: number } }
  /** `false`: this glass does not take the light under the pointer (see LIGHT). Every other glass does, unless that light is turned off. */
  pointerLight?: boolean
  /**
   * Another view this glass continues (one shape drawn by two canvases, each on its side of a
   * seam): it takes that view's light of a press (LIGHT) as it is, where it is on screen, instead
   * of one of its own, so the light does not stop at the seam.
   */
  lightOf?: GlassView
  /** Lens centre on screen, for aiming the cursor light. */
  screenX: number
  screenY: number
  /**
   * How large one CSS px of the canvas is on screen: the host's own CSS `scale` and its
   * ancestors' (1 when omitted). Glass that melts into its neighbours (COHESION) is measured with it.
   */
  scale?: number
}

export type GlassView = {
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D
  dirty: boolean
  /**
   * Set it (and wake the engine) when what lies behind the glass may have changed and the glass
   * itself has not, as on scroll: the layers are painted again, sizes and colours are not re-read.
   */
  repaint?: boolean
  visible: boolean
  /** Advance springs; return true while anything still moves. */
  step: (dt: number, reducedMotion: boolean) => boolean
  /** The shape to draw, or null to clear. `refresh`: re-read sizes and colours. */
  lens: (refresh: boolean) => GlassLens | null
  /** The first frame reached the canvas. */
  drawn?: () => void
  /** The GPU context is gone: return to the plain CSS look. */
  lost: () => void
  /**
   * `true`: a pointer that holds this glass pulls it after itself (see PULL). Buttons ask for it;
   * no other glass is pulled. A view may change it at any time: set back to `false`, held glass is let go.
   */
  pull?: boolean
  /** Set by the engine: a pointer holds this glass and may be pulling it. The press lasts as long, outside the glass too. */
  held?: boolean
  /**
   * The CSS scale this view wants on its host (1 = none), when it swells its host itself. The
   * engine writes the host's `scale`: this, times the stretch of a pull. A view that sets it
   * never writes `host.style.scale` itself.
   */
  grow?: number
  /**
   * `true`: this glass is a button (see "The light of a press", above GLOW). A press on it lets
   * light in where it lands (GLOW), on top of the light every glass takes under a press (LIGHT).
   * Left out, the glass is a surface (a card, a menu, a lens) and takes LIGHT alone. The engine
   * hears the press and the keys itself: a view only says what it is.
   */
  button?: boolean
  /** With `button`: the element a press must land in, when it is not the glass's host. */
  pressArea?: Element
  /**
   * `false`: this surface does not take the engine's light around a choice pressed in it (see the
   * rule above GLOW), because it brings that light itself (GlassPopup's lists do) or wants none.
   */
  choices?: boolean
  /**
   * Set by the engine: where a pull has this glass (px from its rest) and how it stretches its
   * host (1 = not at all), as written on the host this frame. A view reads it to undo the stretch
   * on its canvas and draw it in the glass instead (GlassLayer and GlassPopup do).
   */
  pulled?: { x: number; y: number; sx: number; sy: number }
  /**
   * Set by the engine: the hosts of the glass this one melts into (COHESION), or none. Melted,
   * they are one body with it, so a view leaves them out of its picture of what lies behind
   * (GlassLayer does). The list is replaced only when the glass it names changes.
   */
  near?: Element[]
}

export type GlassEngine = {
  add: (view: GlassView) => void
  remove: (view: GlassView) => void
  /** Schedule a frame (call after changing state the springs read). */
  wake: () => void
  /**
   * Hands the engine a motion that resizes or moves glass from outside it (a spring on a host's
   * height, written to the DOM). `step` is called at the start of every frame, before any glass
   * is measured or drawn, with the seconds since the last one, and says whether it still moves:
   * the glass is then drawn as its host is on that same frame. A loop of its own beside the
   * engine's runs after the glass has drawn, and the glass shows the frame before. A motion
   * that rests is let go of; the function returned lets go of it sooner.
   */
  drive: (step: (dt: number) => boolean) => () => void
  /**
   * Lights a glass at its centre with no press behind it, for one that answers what has ended by
   * itself (see the rule above GLOW). A button takes the light of a press (GLOW: it comes up,
   * holds a moment and fades as it spreads): GlassLayer calls it with the swell of a `pulse`. A
   * surface takes the soft light of a choice made in it (GLOW's `select` values). `on`: the
   * element the light is measured on when it is not the canvas's parent (a thumb in its track);
   * `press: true` gives a surface the button's light, spilling past its edge as an open
   * surface's does (a thumb that has ended a slide: white glass shows a light only around itself).
   * `brief: true` times it by GLOW_BRIEF: it peaks at once and fades fast.
   */
  light: (view: GlassView, how?: { on?: HTMLElement; press?: boolean; brief?: boolean }) => void
  /**
   * Whether a light is still on this glass (a press's, or one `light` gave it). Glass that is only
   * drawn while it moves (a lens that has landed) stays until this is false: taken away sooner,
   * what is left of the light would go out in one frame.
   */
  lit: (view: GlassView) => boolean
  /** Any CSS colour (oklch, var(), color-mix…) → 0..1 RGBA. */
  resolveColor: (css: string) => Rgba
}
