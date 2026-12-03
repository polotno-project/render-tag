import type { PaintBounds } from './shadow.js';

export type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;
export type AnyContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
/** Scratch surfaces for shadow composition. Required outside browsers; return
 * a fresh, compatible canvas (for example, from the caller's canvas library). */
export type CanvasFactory = (width: number, height: number) => AnyCanvas;

export interface ShadowOptions {
  /** Render CSS and caller-supplied canvas shadows (default true).
   * Only shadows are rasterized; foreground stays drawing commands in both modes.
   * Set false to omit shadows without allocating buffers or requiring image and
   * transform APIs. The caller is responsible for any omitted effects. */
  renderShadows?: boolean;
  /** Scratch surfaces for shadows. Required in non-browser environments. */
  createCanvas?: CanvasFactory;
}

interface LayoutInput {
  /** Retain the detached DOM endpoints of a line clamp in its last line box. */
  captureSourceCut?: boolean;
  /** HTML string to render (include <style> tags for CSS) */
  html: string;
  /** Width of the rendering area in CSS pixels */
  width: number;
  /** Height of the rendering area in CSS pixels (auto-sized from content if omitted) */
  height?: number;
  /** Receives layout diagnostics: measurement, wrapping, positioning. */
  debug?: (entry: DebugEntry) => void;
}

interface DrawTarget {
  /** Context to draw onto, unresized and unscaled. Exclusive with `canvas`. */
  ctx?: AnyContext;
  /** Target canvas element (created if not provided). Mutually exclusive with `ctx`. */
  canvas?: AnyCanvas;
  /** Device pixel ratio (default: globalThis.devicePixelRatio ?? 1) */
  pixelRatio?: number;
}

export interface RenderConfig extends LayoutInput, DrawTarget, ShadowOptions {}

export interface LayoutConfig extends LayoutInput {
  /**
   * 2D context used for text measurement. Optional in the browser (a hidden
   * canvas is created); required in non-browser environments. render-tag
   * mutates its font, fontKerning, textRendering, lang and letterSpacing state,
   * resets a non-zero wordSpacing to 0px, and performs no save/restore.
   */
  ctx?: AnyContext;
  /** Cut the laid-out text into units of this level (`LayoutResult.textUnits`) for
   * `drawLayout`'s `paintTextUnit`. Omitted: no unit work at all. */
  textUnits?: TextUnitLevel;
}

export type TextUnitLevel = 'line' | 'word' | 'grapheme';

/** One visually contiguous piece of a unit on one line, in one direction. */
export interface TextUnitFragment {
  /** Its line: an id ordering the line boxes that hold text (white space too) in reading
   * order; an inline-block's rows belong to its outer line. Not an index into
   * `LayoutResult.lines`. */
  line: number;
  /** Left edge and width of the fragment; top and height of its line box. Layout px, like
   * `lineBoxes`: Blink paints each line at a whole pixel (`paintLineSnap`). */
  x: number;
  y: number;
  width: number;
  height: number;
  /** The line's baseline. */
  baseline: number;
  direction: 'ltr' | 'rtl';
  /** Edges of what its text paints at rest: glyph ink as the canvas reports it, 2px past each
   * edge and past strokes, and decoration bands; not CSS shadows (phase 'shadow'). Past its box
   * where an italic overhangs or a line-height is tight: clipped to them, a moving fragment loses
   * nothing it paints and shows in its neighbours' place only as far as its glyphs reach. */
  paintLeft: number;
  paintTop: number;
  paintRight: number;
  paintBottom: number;
}

/**
 * A piece of the laid-out text that `paintTextUnit` paints under its own canvas
 * state. Units are in reading order; white space is never a unit and paints with a
 * unit beside it. Geometry is in layout px, before any canvas transform.
 */
export interface TextUnit {
  /** Position in reading order. */
  index: number;
  /** The logical word it is or belongs to: a word cut by a line wrap keeps one id.
   * Null for a line and a list marker. */
  word: number | null;
  /** What it paints, without white space. */
  text: string;
  /** `marker`: a list marker. `ellipsis`: a line-clamp's '…' (grapheme level; at
   * word level it is part of its word). `atomic`: an inline-block's text, kept whole. */
  kind: 'text' | 'marker' | 'ellipsis' | 'atomic';
  /** Graphemes painted together to keep their shaping (a joining script's run). */
  grouped: boolean;
  /** Union of `fragments`. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Split at a line wrap or a bidi reordering, never at a style change. */
  fragments: TextUnitFragment[];
}

/** One `paintTextUnit` call: set canvas state on `ctx`, then `draw()`. */
export interface TextUnitPaint {
  unit: TextUnit;
  /** The ctx to paint on, saved before the call and restored after it: the draw's, or
   * the scratch layer its shadow is cast from. Change its transform relatively
   * (`translate`, `rotate`, `scale`), not with `setTransform`. */
  ctx: CanvasRenderingContext2D;
  /**
   * What this call paints: the unit's CSS text-shadows (`shadow`, before any text of
   * its paint region; only a unit with one gets this call) or its glyphs, strokes and
   * decorations (`text`). A unit is called once per phase for each paint region it
   * spans, and again when the ctx has a shadow: to find where it lands, and to cast it.
   */
  phase: 'shadow' | 'text';
  /**
   * Paint the unit's part of this phase under the ctx's current state. Not calling
   * it hides the unit; calling it again paints it again. `fill` replaces the glyph
   * fill (solid or background-clip:text) and the color of the unit's decorations that
   * take the text's color (`DecorationEntry.currentColor`); text without a fill
   * (transparent, outline only) keeps its colors. Strokes, explicitly colored
   * decorations and shadows keep theirs. `slice` paints the unit's part of its shaped
   * run instead of its own glyphs: the run clipped to the unit's slice, so units at rest
   * paint exactly as `drawLayout`, ligatures and contextual forms included; moving, a
   * ligature's parts move apart.
   */
  draw(override?: { fill?: string | CanvasGradient | CanvasPattern; slice?: boolean }): void;
}

export interface LayoutResult {
  /** Conservative local paint rectangle, including overflow, strokes,
   * decorations and CSS shadows. Measured on first access and reused.
   * Excludes destination transforms, clipping and canvas effects.
   * Load fonts first; create a new layout after changing content or fonts. */
  readonly paintBounds: PaintBounds;
  /** The complete layout `drawLayout` paints: every run with its own style,
   * position and baseline. Build renderers from this, never from `lines`. */
  layoutRoot: LayoutBox;
  /** Content height in CSS pixels */
  height: number;
  /** A lossy per-line summary for wrap inspection and tests. */
  lines: LayoutLine[];
  /** The text units `LayoutConfig.textUnits` asked for, in reading order. */
  textUnits?: TextUnit[];
}

export interface DrawConfig extends DrawTarget, ShadowOptions {
  /** Layout result from layout() */
  layout: LayoutResult;
  /** Width used during layout (must match) */
  width: number;
  /**
   * Paint each text unit under its own canvas state (needs a layout made with
   * `textUnits`). Box backgrounds and borders stay in place. A frame should be a
   * pure function of the unit: render-tag may call this more than once per unit.
   */
  paintTextUnit?: (paint: TextUnitPaint) => void;
}

export interface DebugEntry {
  type: 'measure-word' | 'line-wrap' | 'line-commit';
  /** Human-readable description */
  message: string;
  /** Relevant data */
  data: Record<string, unknown>;
}

/** A text line extracted from the layout tree */
export interface LayoutLine {
  /** Baseline y, rounded to a whole px; exact baselines are in `layoutRoot`. */
  y: number;
  /** The line's text; flows sharing a row (cells, markers) merge with a space. */
  text: string;
  /** Union of the line boxes: `y` is the top, `height` the effective line
   * height. Use `LayoutBox.lineBoxes` for per-line geometry. */
  bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
}

export interface RenderResult extends LayoutResult {
  /** The canvas that was rendered onto */
  canvas: AnyCanvas;
}

/**
 * One text decoration with its declaring element's color and style. Entries
 * ride down the tree by reference so descendants paint their ancestors' bands
 * (CLAUDE.md "Text paint propagation").
 */
export interface DecorationEntry {
  /** 'underline' | 'line-through' | 'overline' */
  line: string;
  color: string;
  /** `color` is the declarer's text color (no `text-decoration-color`, or `currentColor`). */
  currentColor?: true;
  /** 'solid' | 'double' | 'dotted' | 'dashed' | 'wavy' */
  style: string;
  /** The declaring element's style (by identity): it sets the band's thickness
   * and the underline's position. See `fragmentBands` in render.ts. */
  declarer: ResolvedStyle;
}

/** A corner radius: a px length, or a percentage of the border box. */
export type BorderRadius = number | { pct: number };

/**
 * Resolved style for a single element — all values in px / concrete strings,
 * except corner radii, which may stay a symbolic percentage until paint.
 */
export interface ResolvedStyle {
  // Text
  fontFamily: string;
  fontSize: number;
  fontWeight: number;
  fontStyle: string;
  /** font-variant-caps: 'normal' | 'small-caps' (only small-caps is rendered). */
  fontVariantCaps: string;
  color: string;
  textAlign: string;
  textAlignLast: string;
  textIndent: number;
  textTransform: string;
  textDecorationLine: string;
  textDecorationStyle: string;
  textDecorationColor: string;
  /** Own and ancestor decorations, ancestors first. */
  textDecorations: DecorationEntry[];
  /** text-underline-offset in px; null = `auto`. Inherited; a percentage
   * re-resolves against each element's font size. */
  textUnderlineOffset: number | null;
  /** text-decoration-thickness in px; null = `auto` or `from-font`. */
  textDecorationThickness: number | null;
  /** text-decoration-skip-ink: 'auto' | 'none'. */
  textDecorationSkipInk: string;
  textShadow: string;
  webkitTextStrokeWidth: number;
  webkitTextStrokeColor: string;
  /** The `--rt-text-stroke-image` gradient for -webkit-text-stroke over the
   * declaring element; 'none' = solid `webkitTextStrokeColor`. */
  webkitTextStrokeImage: string;
  webkitTextFillColor: string;
  paintOrder: string;
  /** -webkit-text-stroke corner join: 'round' (default) | 'miter' | 'bevel'. */
  strokeLinejoin: string;
  webkitBackgroundClip: string;
  backgroundImage: string;
  letterSpacing: number;
  wordSpacing: number;
  fontKerning: string;
  /** CSS `text-rendering`, lower-cased: auto | optimizespeed | optimizelegibility | geometricprecision. */
  textRendering: string;
  /** The element's HTML `lang`, or its nearest ancestor's; `inherit` (the canvas's own) when none sets it. */
  lang: string;
  /** The enclosing `<a>`'s `href` as written, if any: carried for link export, never resolved or styled. */
  href?: string;
  lineHeight: number;
  verticalAlign: string;
  whiteSpace: string;
  wordBreak: string;
  overflowWrap: string;
  /** unicode-bidi: 'normal' | 'bidi-override' | 'isolate' | 'isolate-override' | 'embed' */
  unicodeBidi: string;
  direction: string;

  // Box
  display: string;
  /** px, sizing the box `box-sizing` names (content box by default); 0 = auto. */
  width: number;
  /** null = auto (the flex automatic min-content floor); number = explicit CSS min-width. */
  minWidth: number | null;
  minHeight: number; // 0 = none
  paddingTop: number;
  paddingRight: number;
  paddingBottom: number;
  paddingLeft: number;
  marginTop: number;
  marginRight: number;
  marginBottom: number;
  marginLeft: number;
  backgroundColor: string;

  // Border
  borderTopWidth: number;
  borderTopColor: string;
  borderTopStyle: string;
  borderRightWidth: number;
  borderRightColor: string;
  borderRightStyle: string;
  borderBottomWidth: number;
  borderBottomColor: string;
  borderBottomStyle: string;
  borderLeftWidth: number;
  borderLeftColor: string;
  borderLeftStyle: string;
  /** Corner radii: px, or `{ pct }` of the border box, resolved at paint. */
  borderTopLeftRadius: BorderRadius;
  borderTopRightRadius: BorderRadius;
  borderBottomRightRadius: BorderRadius;
  borderBottomLeftRadius: BorderRadius;

  // Flex
  flexDirection: string;
  gap: number;
  flexGrow: number;
  flexShrink: number;
  /** `flex-basis` in px — the box `box-sizing` names, like `width` — or `null` for `auto`. */
  flexBasis: number | null;

  // List
  listStyleType: string;

  /** `(-webkit-)line-clamp` line count; 0 = none. */
  lineClamp: number;
}

/** A node in our styled tree (no positions — layout computes those) */
export interface StyledNode {
  source?: TextSource;
  /** Original DOM element (null for text nodes) */
  element: Element | null;
  /** Tag name in lowercase, '#text' for text nodes */
  tagName: string;
  /** Resolved CSS style */
  style: ResolvedStyle;
  /** Child nodes */
  children: StyledNode[];
  /** Text content (only for text nodes) */
  textContent: string | null;
  /** For list items: the marker text (e.g. "•", "1.") */
  listMarker?: string;
  /** List counter for ordered items and other numerically formatted markers. */
  listOrdinal?: number;
  /** For list items: properties set by `::marker` rules (unset keys fall back to the `<li>`). */
  markerStyle?: Partial<ResolvedStyle>;
  /** For list items: `::marker { content: none }` hides the marker. */
  markerHidden?: boolean;
}

/** A positioned text run ready for canvas rendering */
export interface LayoutText {
  /** Per-character justify expansion when this run differs from the line: a preserved space group or an unexpanded NBSP. */
  justifySpacing?: number;
  type: 'text';
  text: string;
  /**
   * `text` with the soft hyphens (U+00AD) and zero-width spaces (U+200B, `<wbr>`) layout
   * dropped put back in place, for text another program wraps again. Present only when the
   * run had one. A soft hyphen a line broke at is not in it: the '-' drawn there stands for it.
   */
  textWithBreakOpportunities?: string;
  x: number;
  y: number; // baseline y
  width: number;
  style: ResolvedStyle;
  /** The line's own baseline, present only when `vertical-align` moved `y`. */
  lineBaselineY?: number;
  /** background-clip:text paint of the nearest INLINE declarer, over its
   * fragment on this line (block declarers thread down at paint). */
  clip?: { image?: string; color?: string; x: number; y: number; width: number; height: number };
  /** --rt-text-stroke-image of the nearest INLINE declarer, like `clip`. */
  strokeImage?: { image: string; x: number; y: number; width: number; height: number };
}

/** Origin of a styled text leaf, including generated quotes. */
export interface TextSource {
  node: Node;
  point?: (offset: number) => SourcePoint;
}

/** A position in the detached DOM used for layout. */
export interface SourcePoint {
  node: Node;
  /** UTF-16 text offset; for an element, 0 is before it and 1 is after it. */
  offset: number;
  /** Visible part of a character expanded by text-transform, or a discretionary hyphen. */
  suffix?: string;
}

export interface SourceCut {
  end: SourcePoint;
  /** Node supplying the ellipsis style. A blank cut line draws no ellipsis. */
  ellipsis?: Node;
  /** All the words on this wrapped line were displaced by the ellipsis. */
  ellipsisOnNewLine?: boolean;
}

/** A line box in canvas coordinates, before the lossy `result.lines` merge. */
export interface LayoutLineBox {
  sourceCut?: SourceCut;
  /** Extra advance of each stretchable space group, in CSS pixels. */
  justifySpacing?: number;
  /** Offset from the line box's x to the first physical advance after bidi placement. */
  textOffsetX?: number;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Ends at <br> or a preserved newline; false for a wrap, end of content or clamp. */
  endedByHardBreak: boolean;
}

/** A positioned box (element) */
export interface LayoutBox {
  type: 'box';
  style: ResolvedStyle;
  x: number;
  y: number;
  width: number;
  height: number;
  tagName: string;
  children: LayoutNode[];
  /** This box's own inline lines, blank ones included (width 0). */
  lineBoxes?: LayoutLineBox[];
  listMarker?: string;
  /** List counter for ordered items and other numerically formatted markers. */
  listOrdinal?: number;
}

export type LayoutNode = LayoutText | LayoutBox;
