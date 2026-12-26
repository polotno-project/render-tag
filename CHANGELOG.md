# Changelog

Only the interesting, user-visible changes. Full detail lives in the git history.

## 0.5.2 — 2026-12-26

- Line heights are 0.5.0's again. Matching Chrome's last 1/64px in 0.5.1 changed computed ratios in existing designs, and could move a line of text by a pixel.

## 0.5.1 — 2026-12-26

- A unitless `line-height` is multiplied in 32-bit floats, as Chrome does. It changes some computed ratios (`83px` × `123/83`) by 1/64px, which can move a line of text by a pixel. Taken back in 0.5.2.

## 0.5.0 — 2026-12-03

- Editable text exporters can use `run.textWithBreakOpportunities ?? run.text` to preserve soft hyphens, zero-width spaces, and `<wbr>` when another program wraps the text.
- Trailing spaces before `<br>` follow the inline element’s `white-space` setting. Centered text now lines up with Chrome when a span and its paragraph handle spaces differently.

## 0.4.8 — 2026-12-03

- Pass `captureSourceCut: true` to keep the exact HTML prefix at a line clamp and find the inline style Canvas used for the ellipsis.
- Line boxes expose where text starts after bidirectional layout and how much space justification adds. Text runs report an override when a space expands by a different amount.
- List items expose their numeric ordinal, including when the marker uses letters or Roman numerals, so editable lists can resume at the correct number.

## 0.4.7 — 2026-11-23

- `radial-gradient` and `repeating-radial-gradient` now paint text (`background-clip: text` and `--rt-text-stroke-image`) as Chrome draws them: circles and ellipses, every size keyword and length, any `at` position. Before, such text was invisible. Thanks to @nikigan ([#5](https://github.com/polotno-project/render-tag/pull/5)).
- An ellipse needs more than the Canvas API offers. On a raster canvas it is painted through a scratch canvas (`createCanvas` where given). A vector adapter receives a circle and may implement `setTransform(matrix)` on its gradients to get the ellipse; without it the circle stays. An adapter with no `createRadialGradient` gets the first color as a solid fill. See "PDF and other vector adapters" in the README.
- Gradient lengths in font and viewport units (`red 1em`, `circle 5vw`) and in `calc()` now resolve, for linear gradients too, and a single-stop gradient paints.
- With several background layers the first gradient paints, as in CSS; a linear layer no longer wins over a radial one above it. A gradient nested in another function (`image-set(...)`) no longer paints.
- Underlines stay whole where the canvas returns noise instead of its pixels (Firefox with `privacy.resistFingerprinting`); they were cut at random.

## 0.4.6 — 2026-11-18

- Underlines and overlines skip the glyphs that cross them (`text-decoration-skip-ink: auto`, the CSS default), with Chrome's gaps: the descenders of `g`, `p`, `y` no longer run through the line. `text-decoration-skip-ink: none` keeps the line whole, as before.
- Because of that, drawing underlined or overlined text needs a scratch canvas, also under `renderShadows: false`. Browsers and Node canvases provide one by themselves. A ctx with no canvas behind it (a PDF or SVG proxy) now throws for such text unless `createCanvas` is given or the text sets `text-decoration-skip-ink: none`.
- In Node, shadows no longer need `createCanvas`: the scratch canvas is made with the destination canvas's own class.
- A text run inside `<a href>` reports the link in `style.href`, as written, for exporting links (a PDF annotation, an SVG `<a>`). Text on a path reports it on each glyph. A run never spans two links.

## 0.4.5 — 2026-11-13

- `render-tag/umd` is no longer a package export: under `"type": "module"` it resolved to an empty module. `lib/render-tag.umd.js` still ships for a classic `<script>` tag.
- No longer supported: HTML's forgiving `<font color>` parsing (`chucknorris`) and two-keyword `display` values (`inline flex`). A named or hex `<font color>` works as before.
- The root container stands for both `html` and `body`: `rem` is html's font size, so the `html { font-size: 62.5% } body { font-size: 1.6rem }` reset gives 16px text, as in Chrome.
- A list inside a table cell, or beside bare text in a flex container, now draws its markers.
- `min-height` applies to flex containers and tables, a column flex container no longer adds its gap after the last item, and a column flex item sizes to its bare text.
- A block with `font-size: 0` no longer breaks the layout of everything after it.
- A word broken by `overflow-wrap`, or continued across inline elements, never splits a grapheme cluster (a combining mark, a ZWJ emoji).
- A soft hyphen at an element's edge (`aaaa&shy;<b>bbbb</b>`) is a break opportunity with its `-`, as in Chrome.
- A `-webkit-line-clamp` that fits exactly keeps the last block's bottom margin when white space follows that block.
- A CSS-wide keyword works on the `border`, `flex`, `list-style` and `-webkit-text-stroke` shorthands: `border: unset` removes a stylesheet's border.
- `background: linear-gradient(…) center/cover` is no longer dropped, and `border-style: solid` without a width draws a medium (3px) border.
- The `font` shorthand resets `font-kerning`, and the `dir` attribute yields to a CSS `direction`.
- `::marker` lengths in `em` follow the marker's own font size, and the last `content` declaration decides whether the marker shows.
- `background-color: inherit` from a `currentcolor` background takes the child's color, as borders do.
- Borders, text strokes and decorations ignore the caller's line dash, cap, miter limit and dash offset.
- On a canvas without `ctx.reset()`, a reused text-shadow canvas no longer casts a stray shadow of its own.
- Text on a path: a minified SVG arc (`a50 50 0 01100 0`) draws, and glyphs ignore the caller's `textAlign` and `direction`.

## 0.4.4 — 2026-11-09

- A Latin, Greek or Cyrillic word after text in another script sits where Chrome puts it. Since 0.4.2 the space before it was kerned into its first letter, which Chrome never does across scripts: in Arial 40px, "Arial" in `こんにちは Arial` was drawn 2.2px left.
- Text units: each fragment also reports `paintLeft` and `paintRight`, how far its text paints sideways, so a line clipped while it slides keeps an italic's overhang.
- Text units: `paintTop` and `paintBottom` follow the glyphs and decorations closely, instead of reaching at least 1em up and 0.5em down.

## 0.4.3 — 2026-11-09

- A too-long word that `overflow-wrap` must break now first moves to a new line after a preserved space, tab or inline-block before it, as Chrome does. In 0.4.2, ` SNOWBOARDING` under `pre-wrap` was broken on the space's own line, so the text sat a line higher and broke at a different letter.
- A space's own `white-space` decides: a `pre-wrap` space inside a normal paragraph keeps its line, and a `pre` space never wraps.

## 0.4.2 — 2026-11-08

- Firefox and Safari now lay text out exactly as Chrome does: the same line breaks, line heights, baselines, kerning and decoration shapes, instead of each browser's own. Firefox's rounded-up font metrics and its wider synthetic bold are normalized to Chrome's. On Linux, Chrome's default hinted glyph widths are the one exception no other canvas can match.
- Kerning sits where browsers put it: on the first letter of each pair, and across element edges such as `A<span>V</span>`. Text drawn run by run (Firefox, Safari, SVG and PDF export, text units) now lands where Chrome draws it.
- Line ends and starts follow Chrome: a line keeps its last letter's kerning into the space after it unless that space shows, a line's first word is measured on its own, and a space at the end of a paragraph or before `<br>` no longer narrows the box.
- `getFontMetrics()` now returns the whole-pixel font box that layout uses, so baselines placed with `lineBaselineOffset()` line up with render-tag's own in Node and Firefox.
- `word-break: break-all` fills the line before breaking a word, and keeps punctuation, apostrophes, quotes and dashes with their neighbors as Chrome does.
- Support `overflow-wrap: anywhere` and `word-break: break-word`. A too-long word breaks before its trailing comma, as browsers do.
- `white-space: break-spaces`: a word wraps together with its first space, and a run of spaces can break after any of them.
- Break before and after an em dash (but not between two em dashes or next to a straight quote), after U+2010 and U+2012 dashes, and between Yi syllables.
- Padding, borders and margins of inline elements are no longer break points inside a word. A too-long word after a padded element no longer leaves a line holding only the padding.
- `text-rendering` and the HTML `lang` attribute now reach text shaping. Chrome honours both, Firefox only `lang`.
- `<b>` and `<strong>` are bolder than their parent, as in browsers.
- In Node, `font-style: oblique` under 14° draws upright, as Chrome does.

## 0.4.1 — 2026-10-29

- Draw list bullets at their exact size and place in Chrome on Windows, Linux, ChromeOS and Android, as on macOS: Chrome there reports a bullet's ink in whole pixels, which put it up to 1.6px off.
- Keep a space's kerning into the next word under `white-space: pre`, `pre-wrap` and `break-spaces` (in Arial before "A", "T" or "Y"): the rest of such a line no longer drifts right of the browser's layout.
- Text units: a word after a kerned space paints exactly where `drawLayout` paints it, so word and line units at rest no longer sit up to a pixel off.

## 0.4.0 — 2026-10-29

- Animate text by line, word or letter: `layout({ textUnits })` cuts the laid-out text into units, and `drawLayout({ paintTextUnit })` paints each one under its own canvas state, with its gradient, stroke, decorations and shadow. See the [live examples](https://polotno.com/render-tag/#motion).
- Draw list bullets at Chrome's size and position in every browser: they were about half size and too high in WebKit, and 1.5px off in Firefox. Bold and italic lists keep a full-size bullet, and numbers follow the item's weight and style.
- Lay out bulleted lists up to 2.5× faster in Firefox and 1.5× faster in WebKit.
- Apply the horizontal margins of inline elements, and their padding and borders even when they paint no background, as browsers do.
- `word-spacing` now also widens preserved spaces and no-break spaces, as browsers do.
- Fix `<bdo dir="rtl">` and `unicode-bidi: bidi-override`: wrapped text is reordered per line, combining marks and emoji stay whole, and Hebrew and Arabic no longer paint mirrored. Vector adapters receive such text wrapped in U+202E…U+202C.
- Place Hebrew on a path letter by letter, so it follows the curve.
- Draw bordered boxes about twice as fast.
- Keep `letter-spacing` and `word-spacing` on canvases that ignore `ctx.letterSpacing` and `ctx.wordSpacing` (Safari before 18.4, node-canvas, Chrome before 99, Firefox before 115): render-tag now measures and places the spacing itself, as Chrome spaces it, so spaced text no longer loses its spacing or runs past a right-aligned box there.

## 0.3.3 — 2026-10-24

- Lay out and draw faster with fewer allocations: plain ASCII text skips Unicode segmentation, a word split across many inline styles lays out in linear time instead of quadratic, and drawing derives each style's text state once per draw.
- Fix a memory leak: a kept `layout()` result whose styles used percentages held on to the measuring canvas context. A kept `layoutTextOnPath()` result now also releases it once `paintBounds` is read.
- Fix `line-height: inherit` and `text-underline-offset: inherit` after an earlier value on the same element: they now take the parent's value, as browsers do.

## 0.3.2 — 2026-10-14

- Break lines where Chrome and WebKit break them at the edge of the box: the available width is truncated to the engines' 1/64px layout grid and a line is kept up to one unit over it, instead of a flat 0.02px tolerance. Text fitted to a fractional width (for example `751.855px`) no longer re-wraps between the DOM and the canvas.

## 0.3.1 — 2026-10-14

- Fix `-webkit-line-clamp` dropping the "…" when the cut falls at a paragraph boundary (`<p>Intro</p><p>two</p><p>three</p><p>four</p>` clamped to 3 lines now ends in "three…", like Chrome).

## 0.3.0 — 2026-10-13

- Lay out long documents up to twice as fast and stop retaining memory across calls: line tops no longer live in a module-level table, and plain Latin, Greek and Cyrillic text is measured after the previous word only (same line breaks, about half the `measureText` calls).
- Draw plain text with one `fillText` per fragment in Chromium, including shadowed text and fragments beside decorated or boxed siblings: about three times fewer drawing commands, closer to Chrome's own shaping.
- Draw text on a path with one transform per run instead of a save/translate/rotate per glyph, cull shadow tiles by glyph, and paint its decorations at the measured browser positions with continuous dashes and waves.
- Stroke a uniform border as one rectangle, so translucent corners are no longer double-blended.
- Fix hangs on extreme input: a huge font size or blur inside `text-shadow`, and deeply nested elements matched by a long descendant selector.
- Fix a dotted underline exactly two dots wide painting as a solid line, NaN geometry from a `pre-wrap` tab at `font-size: 0` or malformed path data, and author text named `constructor` corrupting the cascade.
- Reject non-finite `width` and `pixelRatio`, and release the measuring context once `paintBounds` is read.
- Remove the `accuracy` option: layout is canvas measurement only and never touches the DOM.
- Ship no source maps or Node entry shims; the package is 208 KB packed instead of 454 KB. Types are now strict.

## 0.2.2 — 2026-10-08

- Speed up text layout by reusing measurements and preparing inline content once per layout call; reduce temporary layout allocations.
- Resolve CSS selectors, shorthands, inheritance and invalid values more like browsers; add relative units, CSS math functions and `box-sizing` support.
- Improve mixed-direction text across inline styles with Unicode bidirectional ordering, including text on a path.
- Match browser line heights, baselines, text decorations, gradients and text shadows more closely while preserving foreground drawing commands for vector adapters.
- Fix width constraints and percentage sizing in inline blocks, flex items and table cells.
- Update the website with editable rich text, rendering examples, layout measurements, and a fresh-render performance comparison.

## 0.2.1 — 2026-09-28

- Text on a path now applies CSS `text-transform`.
- Capitalization follows browser word boundaries across inline styles, quotes and inline blocks.
- Text on a path omits `display:none` descendants.

## 0.2.0 — 2026-09-23

- Add lazy `paintBounds` to ordinary and curved text layouts, including overflowing glyphs, strokes, decorations and CSS shadows.
- Account for synthetic italic overflow in WebKit when sizing text paint buffers.

## 0.1.37 — 2026-09-16

- Expose per-box line geometry and hard breaks through `LayoutBox.lineBoxes`, including blank lines from `<br>` and preserved newlines.
- Match native HTML text-decoration color and thickness when text has a stroke, including text on a path.

## 0.1.36 — 2026-09-16

- Fix Safari shadow corruption on scaled gradient text.
- Shadows stay behind text fill, outlines and decorations without repainting the foreground, including text on a path.
- Shadow buffering preserves foreground drawing commands for vector adapters. Add `createCanvas` for Node shadow rendering and `renderShadows: false` to omit effects.

## 0.1.35 — 2026-08-26

- Fix: text on a path applied `letter-spacing` twice — curved text drew at double the requested tracking, and centered text sat half a space off center.
- Fix: text on a path could drop its last glyph with `align: right` or `align: justify` when `letter-spacing` was set, and a gradient across the text ran out before that glyph's ink.

## 0.1.34 — 2026-08-25

- `border-radius` support: backgrounds and uniform borders, per-corner values, percentages (`50%` draws real circles/ellipses). Closes [#2](https://github.com/polotno-project/render-tag/issues/2).
- Fix: the `border` shorthand truncated `rgb()`/`hsl()` colors and painted the border with a leftover color.
- Fix: inline background boxes now follow `vertical-align`, and super/sub offsets match each engine's own rule (thanks @jacobmolby, [#3](https://github.com/polotno-project/render-tag/pull/3)).
- More accurate line breaking: CJK punctuation glue (kinsoku), hyphen and inline-block breaks, and flex items sized from real flex base sizes.
- Chrome canvas output keeps text shaping across spaces (a plain run paints as one `fillText`).
- API for external renderers: layout node types (`LayoutBox`, `LayoutText`, `ResolvedStyle`, …), `getFontMetrics` and `tabStopMetrics` are exported; `layoutRoot` is documented as the rendering surface (`lines` is a lossy summary).

## 0.1.33 — 2026-08-21

- Fix: negative list margins are preserved instead of clamped.

## 0.1.32 — 2026-08-20

- `lineBaselineOffset` exported — the one baseline-placement rule shared with external renderers.
- Fix: `getFontMetrics` no longer leaves the ctx font changed.

## 0.1.31 — 2026-08-20

- Unknown engines default to Blink behavior (Chrome-first), so exotic browsers get Chrome's output instead of a mix.

## 0.1.30 — 2026-08-20

- Line boxes are built the way each engine builds them: mixed font sizes and `vertical-align` on one line now stand at the correct height and baseline.

## 0.1.29 — 2026-08-13

- `text-underline-offset` and `text-decoration-thickness` support.

## 0.1.28 — 2026-08-13

- Decoration lines (underline/strikethrough) take their thickness and position from the decorating element, matching the browser.

## 0.1.27 — 2026-07-29

- Fix: crash at inline-run boundaries; emoji may break between runs again.

## 0.1.26 — 2026-07-15

- Fix: gradient text (`background-clip: text`) and text-stroke gradients survive `break-word` splits.

Older releases: see the git history.
