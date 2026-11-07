import { type GlassInsets, type GlassPane, opt, TautPlugin } from '$taut'

type Rgba = [number, number, number, number]

/** an OKLCH color: lightness 0 to 1, chroma 0 to about 0.4, hue in degrees */
type Oklch = { l: number; c: number; h: number }

type GlassStyle = 'regular' | 'clear'

/**
 * the tint's alpha at which the glass is matched to Slack's colors. Other transparencies don't match it again, which
 * takes ever more extreme tints, but fade that same tint out toward clear glass, or blend it toward Slack's own color
 * as the glass turns opaque, so the slider moves the look steadily one way.
 */
const MATCHED_ALPHA = 0.6

/** how much of the sidebar's own color stays over the glass, which keeps it apart from the message panes */
const SIDEBAR_OPACITY = 0.15

type GlassFit = {
  /** how light untinted glass looks */
  haze: number
  /** how light the tint itself looks through it: p0 + p1 t + p2 t² - k c for a tint of lightness t and chroma c */
  p0: number
  p1: number
  p2: number
  k: number
  /** how much of the tint's chroma shows at alpha `a`: s a^q e^(bloom (t - 0.5)²) for a tint lighter than 0.5 */
  s: number
  q: number
  bloom: number
}

/** clear glass looks the same in light and dark */
const CLEAR_GLASS: GlassFit = {
  haze: 0.64,
  p0: 0.147,
  p1: 0.574,
  p2: 0.303,
  k: 0.589,
  s: 1.08,
  q: 1.04,
  bloom: 11,
}

/**
 * how glass looks with a tint at alpha `a`. Its lightness is (1 - a) haze + a (p0 + p1 t + p2 t² - k c), OKLab
 * lightness as the color Slack would paint to match the glass, averaged over a white and a black backdrop behind the
 * window. Its chroma is the tint's times s a^q e^(bloom (t - 0.5)²), on whichever backdrop shows more: clear glass
 * shows a light tint's color several times over a dark backdrop, regular glass less so. Fit to 257 measurements on the
 * macOS 27 beta, lightness within about 0.016 (0.04 at worst) and chroma within about 15%, though dark regular glass
 * was only measured with tints near t = 0.5.
 */
const GLASS: Record<'light' | 'dark', Record<GlassStyle, GlassFit>> = {
  light: {
    regular: {
      haze: 0.876,
      p0: 0.174,
      p1: 0.771,
      p2: 0.076,
      k: 0.833,
      s: 1.06,
      q: 1.18,
      bloom: 5.5,
    },
    clear: CLEAR_GLASS,
  },
  dark: {
    regular: {
      haze: 0.419,
      p0: 0.07,
      p1: 0.582,
      p2: 0.402,
      k: -0.741,
      s: 1.11,
      q: 0.76,
      bloom: 0,
    },
    clear: CLEAR_GLASS,
  },
}

/**
 * the tint and glass material that make glass at `alpha` look like `target` on average over light and dark backdrops,
 * so it strays from Slack's own colors as little as it can either way. The material is the one whose untinted glass is
 * nearest the target in lightness, so a dark color isn't made by darkening light glass with a nearly black tint, unless
 * only the other can reach it, and `appearance` when both are as near (clear glass looks the same in either). Its
 * chroma is set so the glass is no more colorful than the target over either backdrop, where it shows the most.
 */
function themeTint(
  target: Oklch,
  alpha: number,
  style: GlassStyle,
  appearance: 'light' | 'dark'
): Oklch & { appearance: 'light' | 'dark' } {
  const a = Math.max(alpha, 0.01)
  const h = target.h
  // chroma as it will be sent, which fitting into sRGB can lower
  const chroma = (material: 'light' | 'dark', t: number) => {
    const fit = GLASS[material][style]
    const gain =
      fit.s * a ** fit.q * Math.exp(fit.bloom * Math.max(t - 0.5, 0) ** 2)
    return fitChroma({ l: t, c: Math.min(0.4, target.c / gain), h })
  }
  const look = (material: 'light' | 'dark', t: number) => {
    const { haze, p0, p1, p2, k } = GLASS[material][style]
    return (
      (1 - a) * haze + a * (p0 + p1 * t + p2 * t * t - k * chroma(material, t))
    )
  }
  // the root of p2 t² + p1 t + (p0 - k c) = (target - (1 - a) haze) / a in 0 to 1, where it rises
  const solve = (material: 'light' | 'dark', c: number) => {
    const { haze, p0, p1, p2, k } = GLASS[material][style]
    const x = (target.l - (1 - a) * haze) / a - p0 + k * c
    const t =
      Math.abs(p2) < 1e-6
        ? x / p1
        : (-p1 + Math.sqrt(Math.max(p1 * p1 + 4 * p2 * x, 0))) / (2 * p2)
    return Math.min(Math.max(t, 0), 1)
  }
  // how far the target is outside what a material can look like
  const miss = (material: 'light' | 'dark') =>
    Math.max(look(material, 0) - target.l, target.l - look(material, 1), 0)
  const nearest = (['light', 'dark'] as const).toSorted(
    (x, y) =>
      Math.abs(GLASS[x][style].haze - target.l) -
        Math.abs(GLASS[y][style].haze - target.l) || (x === appearance ? -1 : 1)
  )
  const material = miss(nearest[1]) < miss(nearest[0]) ? nearest[1] : nearest[0]
  // the chroma that fits depends on the lightness, so solve again with it
  const first = solve(material, chroma(material, 0.5))
  const l = solve(material, chroma(material, first))
  return { l, c: chroma(material, l), h, appearance: material }
}

/** the corner radius of a macOS 26 window, and of Slack's panes there (its `--tahoe` 12px) */
const WINDOW_RADIUS = 16
const PANES_RADIUS = 12

/** where Slack's sidebar and message panes sit until it has drawn them: below the top bar, beside the rail, 4px in from the edges */
const DEFAULT_INSETS: GlassInsets = [40, 4, 4, 70]

const toLinear = (v: number) =>
  v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
const fromLinear = (v: number) =>
  v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055

/** linear sRGB from OKLCH, unclipped */
function linearFromOklch({ l, c, h }: Oklch): number[] {
  const a = c * Math.cos((h * Math.PI) / 180)
  const b = c * Math.sin((h * Math.PI) / 180)
  const l_ = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m_ = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s_ = (l - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ]
}

/** the color's chroma, lowered until it fits in sRGB so lightness and hue hold */
function fitChroma(color: Oklch): number {
  const fits = (c: number) =>
    linearFromOklch({ ...color, c }).every((v) => v >= -1e-4 && v <= 1 + 1e-4)
  if (fits(color.c)) return color.c
  let [min, max] = [0, color.c]
  for (let step = 0; step < 20; step++) {
    const mid = (min + max) / 2
    if (fits(mid)) min = mid
    else max = mid
  }
  return min
}

/** sRGB (0 to 255) from OKLCH, with chroma lowered until it fits */
function rgbFromOklch(color: Oklch): [number, number, number] {
  return linearFromOklch({ ...color, c: fitChroma(color) }).map((v) =>
    Math.round(255 * Math.min(1, Math.max(0, fromLinear(v))))
  ) as [number, number, number]
}

/** `a` moved `t` of the way to `b`, in OKLab */
function mix(a: Oklch, b: Oklch, t: number): Oklch {
  const lab = ({ l, c, h }: Oklch) => [
    l,
    c * Math.cos((h * Math.PI) / 180),
    c * Math.sin((h * Math.PI) / 180),
  ]
  const [l, x, y] = lab(a).map((v, i) => v + (lab(b)[i] - v) * t)
  const h = (Math.atan2(y, x) * 180) / Math.PI
  return { l, c: Math.hypot(x, y), h: h < 0 ? h + 360 : h }
}

/** how different two colors look, in OKLab */
function distance(a: Oklch, b: Oklch) {
  const ab = (color: Oklch) => [
    color.c * Math.cos((color.h * Math.PI) / 180),
    color.c * Math.sin((color.h * Math.PI) / 180),
  ]
  const [[a1, b1], [a2, b2]] = [ab(a), ab(b)]
  return Math.hypot(a.l - b.l, a1 - a2, b1 - b2)
}

/** OKLCH from sRGB (0 to 255) */
function oklchFromRgb(r: number, g: number, b: number): Oklch {
  const [lr, lg, lb] = [r, g, b].map((v) => toLinear(v / 255))
  const l_ = Math.cbrt(
    0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb
  )
  const m_ = Math.cbrt(
    0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb
  )
  const s_ = Math.cbrt(
    0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb
  )
  const l = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_
  const a = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_
  const bb = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_
  const h = (Math.atan2(bb, a) * 180) / Math.PI
  return { l, c: Math.hypot(a, bb), h: h < 0 ? h + 360 : h }
}

/** a token's value as r, g, b (0 to 255) and alpha (0 to 1), whether Slack wrote it as `r, g, b`, rgb(), rgba() or hex */
function parseToken(value: string): Rgba | null {
  const v = value
    .trim()
    .replace(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i, '#$1$1$2$2$3$3')
  const hex = v.match(/^#([0-9a-f]{6})([0-9a-f]{2})?$/i)
  if (hex) {
    const n = Number.parseInt(hex[1], 16)
    const alpha = hex[2] ? Number.parseInt(hex[2], 16) / 255 : 1
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, alpha]
  }
  const parts = (v.match(/^rgba?\((.*)\)$/)?.[1] ?? v)
    .split(/[\s,/]+/)
    .filter(Boolean)
    .map(Number)
  if (parts.length < 3 || parts.some(Number.isNaN)) return null
  return [parts[0], parts[1], parts[2], parts[3] ?? 1]
}

export default class LiquidGlass extends TautPlugin<typeof LiquidGlass> {
  static readonly id = 'LiquidGlass'
  static readonly pluginName = 'Liquid Glass'
  static readonly description =
    'Turns Slack into macOS Liquid Glass (desktop app, macOS 26+)'
  static readonly authors = ['izie', 'jeremy'] as const
  static readonly category = 'fun'
  static readonly defaultConfig = {
    enabled: false,
    clearFrame: opt(
      false,
      'Clear glass around the window, behind the top bar and rail. It blurs less than normal glass.'
    ),
    clearPanes: opt(
      false,
      'Clear glass behind the sidebar and messages. It blurs less than normal glass.'
    ),
    frameTransparency: opt.number(
      40,
      'How much of what is behind the window shows through the frame, in %',
      { min: 0, max: 100 }
    ),
    panesTransparency: opt.number(
      40,
      'How much of what is behind the window shows through the sidebar and messages, in %',
      { min: 0, max: 100 }
    ),
    grayWhenUnfocused: opt(
      true,
      'Let macOS draw the glass flat and gray while Slack is in the background, rather than dimming it as Slack does'
    ),
  }
  /** the sidebar and message panes' distances from the window's edges */
  private insets: GlassInsets = DEFAULT_INSETS
  /** whether Slack's window is focused, as Slack tracks it */
  private focused = true
  /** the theme, insets and focus the glass was last drawn for */
  private synced = ''
  /** the theme's colors for each pane to look like */
  private theme: {
    outer: Oklch
    inner: Oklch
    sidebarOuter: boolean
  } | null = null

  private get settings() {
    const { config } = this
    const style = (clear: boolean): GlassStyle => (clear ? 'clear' : 'regular')
    const fraction = (percent: number) =>
      Math.min(Math.max(percent, 0), 100) / 100
    return {
      outer: style(config.clearFrame),
      inner: style(config.clearPanes),
      frameTransparency: fraction(config.frameTransparency),
      panesTransparency: fraction(config.panesTransparency),
      grayWhenUnfocused: config.grayWhenUnfocused,
    }
  }

  start() {
    if (!this.api.glass) {
      this.log('Liquid Glass needs the desktop app on macOS 26+')
      return
    }
    this.api.patchComponent<Record<string, unknown>>(
      'HelpButton',
      (Original) => (props) => (
        <>
          <this.Sync />
          <Original {...props} />
        </>
      )
    )
    // the top bar is drawn from the start, but only this gets the panes' layout: Slack draws their column widths
    // as a style
    this.api.patchComponent<{ layout?: unknown }>(
      'LayoutStyle',
      (Original) => (props) => (
        <>
          <Original {...props} />
          <this.Sync layout={JSON.stringify(props.layout)} />
        </>
      )
    )
    this.apply()
  }

  /** renders nothing, and reads the panes and theme for the glass when the layout, theme or focus changes */
  private Sync = ({ layout }: { layout?: string }) => {
    const { useReduxState } = this.api.redux
    const mode = useReduxState((state) => state.clientTheme)
    const theme = useReduxState((state) => state.userPrefs?.ia_theme)
    const focused = useReduxState((state) => state.window?.main?.isFocused)
    // reading layout and styles makes the browser lay out right away, so only when one of these changes
    React.useLayoutEffect(() => {
      const update = () => {
        this.focused = focused !== false
        this.readTheme()
        this.measure()
        const synced = JSON.stringify([this.theme, this.insets, this.focused])
        if (synced === this.synced) return
        this.synced = synced
        this.apply()
      }
      update()
      // Slack writes its theme's tokens outside React, so they can land after this render
      const frame = requestAnimationFrame(update)
      return () => cancelAnimationFrame(frame)
    }, [mode, theme, focused, layout])
    return null
  }

  /** reads the theme's colors for the panes */
  private readTheme() {
    const background = document.querySelector('.p-theme_background')
    const frame =
      background && parseToken(getComputedStyle(background).backgroundColor)
    const base = parseToken(
      getComputedStyle(
        document.querySelector('.p-ia4_client') ?? document.body
      ).getPropertyValue('--dt_color-base-pry')
    )
    // read on the sidebar, which themes with a dark sidebar give its own tokens
    const sidebarElement = document.querySelector('.p-view_contents--sidebar')
    const sidebar =
      sidebarElement &&
      parseToken(
        getComputedStyle(sidebarElement).getPropertyValue(
          '--dt_color-theme-surf-inv-sec'
        )
      )
    if (!frame || !base || !sidebar) return
    const outer = oklchFromRgb(frame[0], frame[1], frame[2])
    const inner = oklchFromRgb(base[0], base[1], base[2])
    // the sidebar's surface is often see-through over the frame
    const over = sidebar
      .slice(0, 3)
      .map((v, i) => v * sidebar[3] + frame[i] * (1 - sidebar[3]))
    const side = oklchFromRgb(over[0], over[1], over[2])
    const theme = {
      outer,
      inner,
      // a sidebar the color of the frame (like a dark sidebar on a light theme) shares the outer pane
      sidebarOuter: distance(side, outer) < distance(side, inner),
    }
    this.theme = theme
  }

  /** reads where the panes sit */
  private measure() {
    const rect = document
      .querySelector('.p-client_workspace__tabpanel')
      ?.getBoundingClientRect()
    if (!rect?.width) return
    const primary = document
      .querySelector('.p-view_contents--primary')
      ?.getBoundingClientRect()
    const left =
      this.theme?.sidebarOuter && primary?.width ? primary.left : rect.left
    const insets = [
      rect.top,
      window.innerWidth - rect.right,
      window.innerHeight - rect.bottom,
      left,
    ].map(Math.round) as GlassInsets
    this.insets = insets
  }

  /** a pane of glass tinted to look like `target` at the default transparency */
  private pane(
    style: GlassStyle,
    insets: GlassInsets,
    radius: number,
    target: Oklch | undefined,
    transparency: number
  ): GlassPane {
    const alpha = 1 - transparency
    // Slack's own mode, from how light its message panes are
    const appearance = (this.theme?.inner.l ?? 0) > 0.6 ? 'light' : 'dark'
    const matched =
      target && alpha > 0 && themeTint(target, MATCHED_ALPHA, style, appearance)
    if (!target || !matched) return { insets, radius, style }
    const opaque = Math.max(alpha - MATCHED_ALPHA, 0) / (1 - MATCHED_ALPHA)
    return {
      insets,
      radius,
      style,
      tint: [...rgbFromOklch(mix(matched, target, opaque)), alpha] as Rgba,
      appearance: matched.appearance,
    }
  }

  /** the glass, and Slack's backgrounds cleared to show it */
  private apply() {
    const {
      outer,
      inner,
      frameTransparency,
      panesTransparency,
      grayWhenUnfocused,
    } = this.settings
    // the outer pane looks like the theme's background, the inner one like the message panes
    let frame = this.theme?.outer
    // Slack dims its theme background to 90% brightness while unfocused
    if (frame && !this.focused && !grayWhenUnfocused) {
      const [r, g, b] = rgbFromOklch(frame).map((v) => v * 0.9)
      frame = oklchFromRgb(r, g, b)
    }
    this.api.glass?.set({
      panes: [
        {
          ...this.pane(
            outer,
            [0, 0, 0, 0],
            WINDOW_RADIUS,
            frame,
            frameTransparency
          ),
          hole: { insets: this.insets, radius: PANES_RADIUS },
        },
        this.pane(
          inner,
          this.insets,
          PANES_RADIUS,
          this.theme?.inner,
          panesTransparency
        ),
      ],
      keepActive: !grayWhenUnfocused,
    })
    this.api.setStyle(
      `
      .p-theme_background { opacity: 0; }
      .p-ia4_client .p-view_contents--sidebar {
        background-color: color-mix(in srgb, var(--dt_color-theme-surf-inv-sec) ${SIDEBAR_OPACITY * 100}%, transparent);
      }
      .p-ia4_client :is(.p-view_contents--primary, .p-view_contents--secondary) {
        background-color: transparent !important;
      }
      ${MESSAGES_CSS}
    `,
      'look'
    )
  }
}

/** slack paints these with an opaque alpha baked in, so its tokens can't clear them */
const MESSAGES_CSS = `
  .p-view_contents :is(.c-message_kit__background, .p-view_header, .p-message_pane, .c-scrollbar__hider, .p-flexpane_header, .c-wysiwyg_container) {
    background-color: transparent !important;
  }
  .p-ia4_client :is(.p-view_contents--primary, .p-view_contents--secondary) {
    --dt_color-base-pry: transparent;
  }
  /* slack overlaps the composer 8px onto the list and paints a fade over the overlap, so the list fades out with a mask instead, gone by the composer's top so nothing shows through it (keeping the layout native) */
  .p-workspace__primary_view_footer--float {
    background: none !important;
  }
  .p-workspace__primary_view_body:has(+ .p-workspace__primary_view_footer--float) {
    mask-image: linear-gradient(to bottom, black calc(100% - 20px), transparent calc(100% - 8px));
  }
`
