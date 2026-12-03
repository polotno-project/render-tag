/**
 * Unit tests for layout logic using mocked measureText.
 *
 * These test deterministic algorithms (line breaking, margin collapsing,
 * hyphen splitting, etc.) without browser dependencies. The mock context
 * uses a fixed character width so tests are predictable and fast.
 *
 * Runs in Node (`npm run test:node`), not a browser: the few cases that go
 * through `layout({ html })` parse with linkedom, which tests/node/parity
 * pins against the browser parser. Node has no Gecko/WebKit UA, so the engine
 * flags always take the Blink branch here — the same branch the Chromium lane,
 * this file's old home, exercised. A case that
 * needs real font metrics belongs in a browser suite instead (the block-strut
 * baseline case lives in tests/line-baseline-parity.test.ts).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { DOMParser as LinkedomDOMParser } from 'linkedom';
import { buildLayoutTree, buildCanvasFont, sameDecorationBand } from '../../src/layout.ts';
import { layout, drawLayout, getFontMetrics, lineBaselineOffset, setDOMParser } from '../../src/index.ts';
import { mockCtx, CHAR_WIDTH } from '../helpers/mock-ctx.ts';
import { recordingCtx, stateWidth } from '../helpers/recording-ctx.ts';
import type { StyledNode, ResolvedStyle, LayoutBox, LayoutText, DecorationEntry } from '../../src/types.ts';
import { collectInlineBoxes, collectTexts } from '../helpers/layout-tree.ts';
import { resolveBidi, lineLevels, visualOrder } from '../../src/bidi.ts';
import { styleFixture as defaultStyle } from '../helpers/style-fixture.ts';

beforeAll(() => setDOMParser(new LinkedomDOMParser()));
afterAll(() => setDOMParser(null));

// ─── Test helpers ──────────────────────────────────────────────────────

const SPACE_WIDTH = CHAR_WIDTH;

/** The mock, kerning each of `pairs` by -3px wherever a measured string holds it. */
function kerningCtx(...pairs: string[]): CanvasRenderingContext2D {
  const ctx = mockCtx();
  const measure = ctx.measureText.bind(ctx);
  ctx.measureText = (s: string) => {
    const m = measure(s);
    const kern = 3 * pairs.reduce((n, pair) => n + s.split(pair).length - 1, 0);
    return kern ? { ...m, width: m.width - kern, actualBoundingBoxRight: m.width - kern } : m;
  };
  return ctx;
}

/** Create a text node. */
function textNode(text: string, styleOverrides: Partial<ResolvedStyle> = {}): StyledNode {
  return {
    element: null,
    tagName: '#text',
    style: defaultStyle(styleOverrides),
    children: [],
    textContent: text,
  };
}

/** Create a block element with children. */
function block(
  tag: string,
  children: StyledNode[],
  styleOverrides: Partial<ResolvedStyle> = {},
): StyledNode {
  return {
    element: null,
    tagName: tag,
    style: defaultStyle({ display: 'block', ...styleOverrides }),
    children,
    textContent: null,
  };
}

/** Create an inline element with children. */
function inline(
  tag: string,
  children: StyledNode[],
  styleOverrides: Partial<ResolvedStyle> = {},
): StyledNode {
  return {
    element: null,
    tagName: tag,
    style: defaultStyle({ display: 'inline', ...styleOverrides }),
    children,
    textContent: null,
  };
}

/** Run layout and return the root box. */
function doLayout(tree: StyledNode, width: number): LayoutBox {
  const ctx = mockCtx();
  const { root } = buildLayoutTree(ctx, tree, width);
  return root;
}

/** Group text nodes into lines by Y position. */
function getLines(root: LayoutBox): string[] {
  const texts = collectTexts(root);
  const lineMap = new Map<number, string[]>();
  for (const t of texts) {
    const y = Math.round(t.y);
    if (!lineMap.has(y)) lineMap.set(y, []);
    lineMap.get(y)!.push(t.text);
  }
  return [...lineMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, words]) => words.join(''));
}

// ─── Tests ─────────────────────────────────────────────────────────────

describe('Layout logic (mocked measureText)', () => {

  // ─── Line breaking ─────────────────────────────────────────────────

  describe('Line breaking', () => {
    it('single line when text fits', () => {
      // "Hello World" = 11 chars = 110px, container = 200px
      const tree = block('div', [
        block('p', [textNode('Hello World')]),
      ]);
      const root = doLayout(tree, 200);
      const lines = getLines(root);
      expect(lines).toEqual(['Hello World']);
    });

    it('wraps when text exceeds width', () => {
      // "Hello World" = 110px, container = 60px
      // "Hello" = 50px fits, " " = 10px, "World" = 50px → 110px > 60px → wrap
      const tree = block('div', [
        block('p', [textNode('Hello World')]),
      ]);
      const root = doLayout(tree, 60);
      const lines = getLines(root);
      expect(lines).toEqual(['Hello', 'World']);
    });

    it('wraps multiple lines', () => {
      // "aa bb cc dd" with 4 words, container = 55px
      // "aa" = 20, " bb" = 30 → 50 fits, " cc" = 30 → 80 > 55 → wrap
      const tree = block('div', [
        block('p', [textNode('aa bb cc dd')]),
      ]);
      const root = doLayout(tree, 55);
      const lines = getLines(root);
      expect(lines).toEqual(['aa bb', 'cc dd']);
    });

    it('respects nowrap', () => {
      const tree = block('div', [
        block('p', [textNode('Hello World Foo Bar')], { whiteSpace: 'nowrap' }),
      ]);
      const root = doLayout(tree, 60);
      const lines = getLines(root);
      expect(lines).toEqual(['Hello World Foo Bar']);
    });
  });

  // ─── Tab lines skip the borderline single-string re-measure ────────

  describe('Tab in borderline re-measure', () => {
    // A preserved tab's advance is position-dependent (next tab stop), but
    // measureText('\t') reports a flat control advance — so the <1px
    // borderline re-measure under-measured tab lines by most of a tab stop
    // and kept words the DOM wraps (all 9 pre-wrap knife widths).
    it('does not let the tab under-measure rescue an overflowing word', () => {
      // 'aaaa'=40, tab at 40 advances to stop 80, 'bb'=20, ' '=10, 'cc'=20:
      // true line = 130 > 129.5. fullText re-measure would see 10 chars =
      // 100px and falsely keep 'cc'.
      const tree = block('div', [
        block('p', [textNode('aaaa\tbb cc', { whiteSpace: 'pre-wrap' })],
          { whiteSpace: 'pre-wrap' }),
      ]);
      const lines = getLines(doLayout(tree, 129.5));
      expect(lines.length).toBe(2);
      expect(lines[1]).toBe('cc');
    });
  });

  // ─── Preserved spaces keep the kerning across them ──────────────────

  describe('Preserved white space measures in context', () => {
    // Arial kerns a space into a following "A" (-0.88px at 16px, measured in Chrome, which
    // places it so under every white-space). The recording ctx kerns " A" too.
    it.each(['pre', 'pre-wrap', 'break-spaces'])('%s lays single-spaced words out as normal does', (whiteSpace) => {
      const runs = (ws: string) => {
        const { ctx } = recordingCtx(600, 200);
        const result = layout({ html: `<p style="margin:0;font:16px Arial;white-space:${ws}">und Aussprache Yes</p>`, width: 600, ctx });
        return collectTexts(result.layoutRoot).map(t => [t.text, +t.x.toFixed(6), +t.width.toFixed(6)]);
      };
      expect(runs(whiteSpace)).toEqual(runs('normal'));
    });
  });

  // ─── Whitespace-only node between inline siblings ──────────────────

  describe('Inter-inline whitespace with newline', () => {
    // Chrome collapses '</span>\n  <span>' to ONE space that takes line
    // width; dropping the node entirely painted the spans flush together
    // and packed lines the DOM wraps (Text decorations & shadows bands).
    it('collapses a newline gap between inline siblings to a space', () => {
      const { lines } = layout({
        html: '<div><span>aaa</span>\n  <span>bbb</span></div>',
        width: 200,
        ctx: mockCtx(),
      });
      expect(lines.map((line) => line.text)).toEqual(['aaa bbb']);
    });

    it('the collapsed space still counts toward wrapping', () => {
      // 'aaa bbb' = 70px > 60px, so it wraps; dropping the space kept 60px.
      const { lines } = layout({
        html: '<div><span>aaa</span>\n<span>bbb</span></div>',
        width: 60,
        ctx: mockCtx(),
      });
      expect(lines.map((line) => line.text)).toEqual(['aaa', 'bbb']);
    });

    it('still drops whitespace between block siblings', () => {
      const { lines } = layout({
        html: '<div><p>aaa</p>\n<p>bbb</p></div>',
        width: 200,
        ctx: mockCtx(),
      });
      expect(lines.map((line) => line.text)).toEqual(['aaa', 'bbb']);
    });
  });

  // ─── CJK kinsoku: closers glue back, openers glue forward ──────────

  describe('CJK punctuation glue (kinsoku)', () => {
    // Measured against Chrome DOM (probe <p>水水水水水水X水水水水水水</p> at
    // 16px, width sweep): Chrome forbids a line break BEFORE the fullwidth
    // closers/stops \u3002\u3001\uFF0C\uFF01\uFF1F\uFF1A\uFF1B\uFF09\u30FB and
    // the closing curly quote \u201D, and forbids a break AFTER the openers
    // \u300C\uFF08. Small kana and \u30FC are NOT glued — Chrome's default
    // line-break:auto breaks before them freely (measured; do not add them).
    it('never starts a line with a fullwidth closer', () => {
      // 4 chars fit per 40px line. \u3002 cannot start line 2, so the
      // preceding \u3042 wraps down with it.
      const tree = block('div', [
        block('p', [textNode('\u3042\u3042\u3042\u3042\u3002\u3042\u3042')]),
      ]);
      expect(getLines(doLayout(tree, 40)))
        .toEqual(['\u3042\u3042\u3042', '\u3042\u3002\u3042\u3042']);
    });

    it('never starts a line with an ideographic comma', () => {
      const tree = block('div', [
        block('p', [textNode('\u6C34\u6C34\u6C34\u6C34\uFF0C\u6C34\u6C34')]),
      ]);
      expect(getLines(doLayout(tree, 40)))
        .toEqual(['\u6C34\u6C34\u6C34', '\u6C34\uFF0C\u6C34\u6C34']);
    });

    it('still breaks freely before ordinary CJK and small kana', () => {
      // Control: plain run splits 4+3; prolonged sound mark may start a line.
      const plain = block('div', [
        block('p', [textNode('\u3042\u3042\u3042\u3042\u3042\u3042\u3042')]),
      ]);
      expect(getLines(doLayout(plain, 40)))
        .toEqual(['\u3042\u3042\u3042\u3042', '\u3042\u3042\u3042']);
      const kana = block('div', [
        block('p', [textNode('\u30B9\u30B9\u30B9\u30B9\u30FC\u30B9\u30B9')]),
      ]);
      expect(getLines(doLayout(kana, 40)))
        .toEqual(['\u30B9\u30B9\u30B9\u30B9', '\u30FC\u30B9\u30B9']);
    });

    it('never ends a line with a CJK opener', () => {
      // 5 chars would fill 50px, but the line cannot END with \u300C — it
      // wraps down with the character it opens.
      const tree = block('div', [
        block('p', [textNode('\u6C34\u6C34\u6C34\u6C34\u300C\u6C34\u6C34\u6C34')]),
      ]);
      expect(getLines(doLayout(tree, 50)))
        .toEqual(['\u6C34\u6C34\u6C34\u6C34', '\u300C\u6C34\u6C34\u6C34']);
    });

    it('never ends a line with a fullwidth opening paren', () => {
      const tree = block('div', [
        block('p', [textNode('\u6C34\u6C34\u6C34\u6C34\uFF08\u6C34\u6C34\u6C34')]),
      ]);
      expect(getLines(doLayout(tree, 50)))
        .toEqual(['\u6C34\u6C34\u6C34\u6C34', '\uFF08\u6C34\u6C34\u6C34']);
    });

    it('glues a closing curly quote to the preceding CJK character', () => {
      const tree = block('div', [
        block('p', [textNode('\uB2E4\uB2E4\uB2E4\uB2E4\u201D\uB2E4\uB2E4')]),
      ]);
      expect(getLines(doLayout(tree, 40)))
        .toEqual(['\uB2E4\uB2E4\uB2E4', '\uB2E4\u201D\uB2E4\uB2E4']);
    });

    it('glues Khmer and Myanmar section signs to the preceding segment', () => {
      // Signs \u17D4 (khan) and \u104B must not start a line; they wrap down
      // with their preceding word (probed against Chrome DOM).
      const khmer = block('div', [
        block('p', [textNode('\u3042\u3042\u3042\u3042\u17D4\u3042\u3042')]),
      ]);
      expect(getLines(doLayout(khmer, 40)))
        .toEqual(['\u3042\u3042\u3042', '\u3042\u17D4\u3042\u3042']);
    });
  });

  // ─── Break before a non-breaking space (UAX #14 LB12a) ─────────────

  describe('Break before NBSP', () => {
    // Measured against the DOM at 15px Open Sans, one char before U+00A0 in
    // `aaaaaaaaaa<c>\u00A0bbbbbbbbbb` at 120px. ONLY `-` `|` `\u2013` `\u2014`
    // let the line break there; letters, `\u2026`, `)`, `\u00BB`, `?`, `/`, `,`
    // and the rest keep the NBSP glued. That is LB12a: `[^SP BA HY] x GL`,
    // where `-` is HY and the three others are BA.
    it('breaks before NBSP after a break-after character', () => {
      // "aa|" = 30px then NBSP glues to "bb" = 30px; container fits only one.
      const tree = block('div', [
        block('p', [textNode('aa|\u00A0bb')]),
      ]);
      expect(getLines(doLayout(tree, 40))).toEqual(['aa|', '\u00A0bb']);
    });

    it('keeps NBSP glued after an ordinary character', () => {
      const tree = block('div', [
        block('p', [textNode('aaX\u00A0bb')]),
      ]);
      // No break opportunity at all: one overflowing line.
      expect(getLines(doLayout(tree, 40))).toEqual(['aaX\u00A0bb']);
    });

    it('breaks before NBSP after an em dash', () => {
      const tree = block('div', [
        block('p', [textNode('aa\u2014\u00A0bb')]),
      ]);
      expect(getLines(doLayout(tree, 40))).toEqual(['aa\u2014', '\u00A0bb']);
    });
  });

  // ─── Hyphen breaking ───────────────────────────────────────────────

  describe('Hyphen breaking', () => {
    it('breaks at hyphens when word overflows on fresh line', () => {
      // "top-to-bottom" = 13 chars = 130px, container = 80px
      // Doesn't fit on fresh line → split at hyphens: "top-" (40px), "to-" (30px), "bottom" (60px)
      // "top-to-" = 70px fits in 80px, "bottom" = 60px fits on next line
      const tree = block('div', [
        block('p', [textNode('top-to-bottom')]),
      ]);
      const root = doLayout(tree, 80);
      const lines = getLines(root);
      expect(lines).toEqual(['top-to-', 'bottom']);
    });

    it('skips hyphen split when first part does not fit on current line', () => {
      // "a zero-width" with container = 15px (very narrow)
      // "a" = 10px fits. "zero-width" = 100px overflows.
      // Hyphen split: "zero-" = 50px. Available = 15 - 10(a) - 10(space) = -5px.
      // First part "zero-" doesn't fit → skip hyphen split → wrap whole word.
      // "zero-width" on fresh line → fresh-line hyphen split: "zero-" (50px > 15px) → char break
      // Actually at 15px, "a" = 10px fits, then "zero-width" wraps to fresh line,
      // then fresh-line split: "zero-" = 50px > 15px, still too wide → char break.
      // But the key point: "a" must be on its own line, not merged with "zero-".
      const tree = block('div', [
        block('p', [textNode('a zero-end')]),
      ]);
      const root = doLayout(tree, 15);
      const lines = getLines(root);
      // "a" on line 1, rest wraps. "zero-end" = 80px > 15px on fresh line.
      // Fresh-line hyphen: "zero-" = 50px > 15px → still too wide → char break.
      // "a" should NOT be merged with the next word.
      expect(lines[0]).toBe('a');
      expect(lines.length).toBeGreaterThan(1);
    });

    it('fits hyphen prefix on current line when word overflows', () => {
      // "aaaa top-to-end" with container = 100px
      // "aaaa" = 40px, " top-to-end" = 10+100 = 110px → total 150px > 100px OVERFLOW
      // Hyphen split: "top-" = 40px → 40+10+40 = 90px fits on current line!
      // Line 1 = "aaaa top-", line 2 = "to-end"
      const tree = block('div', [
        block('p', [textNode('aaaa top-to-end')]),
      ]);
      const root = doLayout(tree, 100);
      const lines = getLines(root);
      expect(lines).toEqual(['aaaa top-', 'to-end']);
    });

    it('breaks a numeric phone token after a hyphen', () => {
      // Chrome exposes ordinary line-break opportunities after these hyphens,
      // including the ones flanked by digits.
      const tree = block('div', [block('p', [textNode('+1-555-123-4567')])]);
      const root = doLayout(tree, 100);
      expect(getLines(root)).toEqual(['+1-555-', '123-4567']);
    });

    it('keeps a leading minus sign with its number', () => {
      const tree = block('div', [block('p', [textNode('Tight -0.5px')])]);
      const root = doLayout(tree, 80);
      expect(getLines(root)).toEqual(['Tight', '-0.5px']);
    });

    it('splits at first fitting hyphen point', () => {
      // "a-b-c-d" = 7 chars = 70px, container = 40px
      // Fresh line, doesn't fit → try hyphen splits
      // "a-" = 20px fits, "b-" = 20px → "a-b-" = 40px fits, "c-" = 20px → 60px > 40 → break
      const tree = block('div', [
        block('p', [textNode('a-b-c-d')]),
      ]);
      const root = doLayout(tree, 40);
      const lines = getLines(root);
      expect(lines).toEqual(['a-b-', 'c-d']);
    });

    it('reserves the visible hyphen width at a soft-hyphen break', () => {
      // "ab­cd­ef": soft hyphens split into pieces ab|cd|ef (char=10).
      // hyphen '-' = 10px. Container = 45px.
      // Chrome only breaks at a soft hyphen if prefix + '-' fits: "ab-" = 30 ≤ 45
      // but "abcd-" = 50 > 45, so it must break after "ab", giving "ab-" / "cdef".
      // Without reserving the hyphen, the engine packs "abcd" (40 ≤ 45) then adds
      // "-" → "abcd-" = 50px overflowing the line.
      const tree = block('div', [
        block('p', [textNode('ab­cd­ef')]),
      ]);
      const root = doLayout(tree, 45);
      const lines = getLines(root);
      expect(lines[0]).toBe('ab-');
    });
  });

  describe('Dash break opportunities', () => {
    // Chrome, Firefox and WebKit alike (measured): a break after U+2010 hyphen, U+2012 figure
    // dash and U+2013 en dash (UAX #14 BA), before and after U+2014 em dash (B2) but not
    // between two of them, none at U+2212 minus.
    const lines = (text: string, width: number) =>
      layout({ html: `<p style="margin:0">${text}</p>`, width, ctx: mockCtx() }).lines.map((l) => l.text.trim());

    it.each(['\u2010', '\u2012', '\u2013'])('breaks after %s', (dash) => {
      expect(lines(`aaaa${dash}bbbb`, 60)).toEqual([`aaaa${dash}`, 'bbbb']);
    });

    it('breaks before and after an em dash, not between two', () => {
      expect(lines('aaaa\u2014bbbb', 45)).toEqual(['aaaa', '\u2014', 'bbbb']);
      expect(lines('aa\u2014\u2014bb', 30)).toEqual(['aa', '\u2014\u2014', 'bb']);
    });

    it('keeps a straight quote with the em dash after it', () => {
      // Chrome, Arial 20px: "aaaa" / "\"— bb", never "aaaa \"" / "— bb" (UAX #14 LB19).
      expect(lines('aaaa "\u2014 bb', 60)).toEqual(['aaaa', '"\u2014 bb']);
      expect(lines("aaaa '\u2014 bb", 60)).toEqual(['aaaa', "'\u2014 bb"]);
      // And before one: "said" / "—\"Stop\"".
      expect(lines('aaaa said\u2014"Stop" bb', 80)).toEqual(['aaaa', 'said', '\u2014"Stop"', 'bb']);
    });

    it('keeps a minus sign whole', () => {
      expect(lines('aaaa\u2212bbbb', 60)).toEqual(['aaaa\u2212bbbb']);
    });

    it('breaks after the Ethiopic wordspace', () => {
      expect(lines('aaaa\u1361bbbb', 60)).toEqual(['aaaa\u1361', 'bbbb']);
    });

    it('breaks after a Tibetan tsheg, not after the non-breaking one', () => {
      expect(lines('aaaa\u0F0Bbbbb', 60)).toEqual(['aaaa\u0F0B', 'bbbb']);
      expect(lines('aaaa\u0F0Cbbbb', 60)).toEqual(['aaaa\u0F0Cbbbb']);
    });

    it('breaks between Yi syllables, as between CJK ideographs', () => {
      expect(lines('\uA2BD\uA2E9\uA14D\uA3ED\uA25C\uA00B', 30)).toEqual(['\uA2BD\uA2E9\uA14D', '\uA3ED\uA25C\uA00B']);
    });
  });

  describe('Emoji cluster breaking', () => {
    it('breaks between emoji clusters in an unspaced run', () => {
      // Each emoji measures 20px (2 UTF-16 units × 10px in the mock).
      // Container 50px: 😀😁 = 40px fits, 😂 wraps. Browsers treat each emoji
      // grapheme as a break opportunity; without the rule the run stays whole.
      const tree = block('div', [block('p', [textNode('😀😁😂')])]);
      const root = doLayout(tree, 50);
      const lines = getLines(root);
      expect(lines.length).toBe(2);
      expect(lines[0]).toBe('😀😁');
    });

    it('never splits inside a ZWJ emoji sequence (family)', () => {
      // 👨‍👩‍👧‍👦 is a single grapheme cluster — must stay intact even when narrow.
      const tree = block('div', [block('p', [textNode('👨‍👩‍👧‍👦')])]);
      const root = doLayout(tree, 10);
      const lines = getLines(root);
      expect(lines.length).toBe(1);
      expect(lines[0]).toBe('👨‍👩‍👧‍👦');
    });
  });

  describe('Adjacent inline spans with no whitespace', () => {
    it('does not break between adjacent spans that have no whitespace between them', () => {
      // <span>RED</span><span>BLUE</span> with no space → "REDBLUE" is one
      // unbreakable unit in CSS (no break opportunity at the element boundary).
      // char=10: REDBLUE = 70px overflows a 40px container but must stay whole.
      const tree = block('div', [
        block('p', [
          inline('span', [textNode('RED')]),
          inline('span', [textNode('BLUE')]),
        ]),
      ]);
      const root = doLayout(tree, 40);
      expect(getLines(root)).toEqual(['REDBLUE']);
    });

    it('still breaks at real whitespace between spans', () => {
      // A space between the spans is a genuine break opportunity.
      const tree = block('div', [
        block('p', [
          inline('span', [textNode('RED')]),
          textNode(' '),
          inline('span', [textNode('BLUE')]),
        ]),
      ]);
      const root = doLayout(tree, 40);
      expect(getLines(root)).toEqual(['RED', 'BLUE']);
    });

    it('break-word splits a word that overflows even when it is split across a span boundary', () => {
      // "Experience" = <span>E</span>xperience, overflow-wrap:break-word.
      // char=10: "Experience"=100. Container=80. Neither "E"(10) nor
      // "xperience"(90) alone exceeds 80, so per-word break-word never fires —
      // the word overflows. The browser breaks the whole word at char level:
      // "Experien"(80) / "ce"(20). The break must span the run boundary.
      const bw = { overflowWrap: 'break-word' as const };
      const tree = block('div', [
        block('p', [
          inline('span', [textNode('E', bw)], bw),
          textNode('xperience', bw),
        ], bw),
      ]);
      const root = doLayout(tree, 80);
      expect(getLines(root)).toEqual(['Experien', 'ce']);
    });

    it('break-word across a span boundary accounts for the glued prefix already on the line', () => {
      // "E"(span) + "xperience". char=10, container=80. The first break chunk
      // must include the "E" already placed: "Experien"(80)/"ce", NOT
      // "xperienc"(broken in isolation, ignoring "E", which would overflow).
      const bw = { overflowWrap: 'break-word' as const };
      const tree = block('div', [
        block('p', [
          inline('span', [textNode('E', bw)], bw),
          textNode('xperience', bw),
        ], bw),
      ]);
      const root = doLayout(tree, 80);
      const lines = getLines(root);
      // First line must not exceed 8 chars (80px / 10px).
      expect(lines[0].length).toBeLessThanOrEqual(8);
      expect(lines.join('')).toBe('Experience');
    });

    it('breaks a hyphenated word at the hyphen even when split across a span boundary', () => {
      // "well-being" = <span>wel</span>l-being. A hyphen is a normal break
      // opportunity (independent of overflow-wrap). char=10: "well-"=50,
      // "being"=50. Container=70: "well-" fits, "being" wraps. The break must
      // happen at the hyphen, which sits across the run boundary.
      const tree = block('div', [
        block('p', [
          inline('span', [textNode('wel')]),
          textNode('l-being'),
        ]),
      ]);
      const root = doLayout(tree, 70);
      expect(getLines(root)).toEqual(['well-', 'being']);
    });

    it('fills the current line up to the hyphen of a split word (hyphen is not last-resort)', () => {
      // "x <span>wel</span>l-being", container=70. Unlike break-word, a hyphen
      // fills the current line: "x well-" / "being" (NOT "x" / "well-being").
      const tree = block('div', [
        block('p', [
          textNode('x '),
          inline('span', [textNode('wel')]),
          textNode('l-being'),
        ]),
      ]);
      const root = doLayout(tree, 70);
      expect(getLines(root)).toEqual(['x well-', 'being']);
    });

    it('wraps a whole word that is split across a span boundary as one unit', () => {
      // "Experience" is split across an inline span: <span>Experie</span>nce.
      // There is NO break opportunity between "Experie" and "nce", so the word
      // must wrap as a unit. The fit check for "Experie" must include the glued
      // "nce" that follows — otherwise "Experie" packs onto the "Music " line
      // and the glued "nce" overflows it.
      // char=10: "Music"=50 +space=10, "Experie"=70, "nce"=30.
      // Width 130: "Music Experie"=130 would just fit, but the full word
      // "Experience"=100 doesn't fit after "Music " (60+100=160>130), so the
      // browser wraps the whole word.
      const tree = block('div', [
        block('p', [
          textNode('Music '),
          inline('span', [textNode('Experie')]),
          textNode('nce'),
        ]),
      ]);
      const root = doLayout(tree, 130);
      expect(getLines(root)).toEqual(['Music', 'Experience']);
    });

    it('handles a non-BMP char in the preceding run at the boundary', () => {
      // <em>🎭</em>! — the glue check inspects the last character of the
      // previous run, and the emoji is a surrogate pair: indexing the
      // code-point array by the code-unit length reads past the end.
      const tree = block('div', [
        block('p', [
          inline('em', [textNode('🎭')]),
          textNode('!'),
        ]),
      ]);
      const root = doLayout(tree, 200);
      expect(getLines(root)).toEqual(['🎭!']);
    });

    it('handles a non-BMP char anywhere in the preceding run at the boundary', () => {
      // Same bug, emoji not last: any surrogate pair in the previous run makes
      // its code-unit length exceed its code-point count.
      const tree = block('div', [
        block('p', [
          inline('em', [textNode('italic 🎭')]),
          textNode('!'),
        ]),
      ]);
      const root = doLayout(tree, 200);
      expect(getLines(root)).toEqual(['italic 🎭!']);
    });

    it('keeps the emoji break opportunity across a span boundary', () => {
      // Emoji are UAX #14 class ID — a break after one is allowed regardless of
      // element boundaries, exactly like CJK. char=10 (emoji = 2 units = 20px),
      // container 40: <em>🎭</em>xxxx must break as "🎭" / "xxxx", matching the
      // single-run "🎭xxxx". Gluing it would overflow the box by 20px.
      const tree = block('div', [
        block('p', [
          inline('em', [textNode('🎭')]),
          textNode('xxxx'),
        ]),
      ]);
      const root = doLayout(tree, 40);
      expect(getLines(root)).toEqual(['🎭', 'xxxx']);
    });

    it('keeps the emoji break opportunity for a VS16 cluster across a span boundary', () => {
      // ❤️ is U+2764 + U+FE0F — a BMP base plus a variation selector, so the
      // boundary character must be read as a GRAPHEME cluster: the last code
      // point alone (U+FE0F) is not emoji, which would glue and overflow.
      // char=10, ❤️ = 2 units = 20px, container 40 — same output as the
      // single-run "❤️xxxx".
      const glued = block('div', [
        block('p', [
          inline('em', [textNode('❤️')]),
          textNode('xxxx'),
        ]),
      ]);
      const single = block('div', [block('p', [textNode('❤️xxxx')])]);
      expect(getLines(doLayout(glued, 40))).toEqual(getLines(doLayout(single, 40)));
      expect(getLines(doLayout(glued, 40))).toEqual(['❤️', 'xxxx']);
    });
  });

  describe('URL break opportunities', () => {
    it('breaks after "?" (query delimiter) inside an unbreakable token', () => {
      // char=10. "q3?lang" = 7 chars. Container 35px.
      // Chrome breaks after the query delimiter "?": "q3?" (30px) fits,
      // "lang" wraps. Without the rule the whole token overflows on one line.
      const tree = block('div', [block('p', [textNode('q3?lang')])]);
      const root = doLayout(tree, 35);
      expect(getLines(root)).toEqual(['q3?', 'lang']);
    });

    it('does NOT break at "/", "&", "=" or "." inside a token', () => {
      // These are NOT break opportunities in Chrome (verified against the
      // browser): a path/query without "?" stays whole and overflows.
      const tree = block('div', [block('p', [textNode('a/b&c=d.e')])]);
      const root = doLayout(tree, 40);
      // 9 chars = 90px overflows 40px but must stay on ONE line (no break).
      expect(getLines(root)).toEqual(['a/b&c=d.e']);
    });

    it('does not split a token that has no "?" follower', () => {
      // Trailing "?" (end of token) must not create a phantom empty fragment.
      const tree = block('div', [block('p', [textNode('Done?')])]);
      const root = doLayout(tree, 200);
      expect(getLines(root)).toEqual(['Done?']);
    });
  });

  // ─── overflow-wrap break-word ────────────────────────────────────────

  describe('overflow-wrap break-word', () => {
    it('breaks long word at content width boundary', () => {
      // "abcdefghij" = 10 chars = 100px, container = 35px
      // overflowWrap on text node (inherited from parent in real pipeline)
      const tree = block('div', [
        block('p', [textNode('abcdefghij', { overflowWrap: 'break-word' })]),
      ]);
      const root = doLayout(tree, 35);
      const lines = getLines(root);
      expect(lines).toEqual(['abc', 'def', 'ghi', 'j']);
    });

    it('prefers a hyphen break over a mid-character break', () => {
      // "well-being"=100, container=70, overflow-wrap:break-word. A hyphen is a
      // normal break opportunity, so the browser breaks there ("well-"/"being")
      // rather than mid-character ("well-be"/"ing"). break-word is last-resort.
      const tree = block('div', [
        block('p', [textNode('well-being', { overflowWrap: 'break-word' })]),
      ]);
      const root = doLayout(tree, 70);
      expect(getLines(root)).toEqual(['well-', 'being']);
    });

    it('char-breaks a hyphen segment that is itself too wide', () => {
      // container=30: each hyphen segment ("well-"=50, "being"=50) still
      // overflows, so it falls back to char-breaking within the segment.
      const tree = block('div', [
        block('p', [textNode('well-being', { overflowWrap: 'break-word' })]),
      ]);
      const root = doLayout(tree, 30);
      expect(getLines(root)).toEqual(['wel', 'l-', 'bei', 'ng']);
    });

    it('never splits a grapheme cluster', () => {
      // Chrome never starts a line with a combining mark (Devanagari "कि", a decomposed "é").
      for (const cluster of ['कि', 'é']) {
        const { lines } = layout({
          html: `<p style="margin:0;overflow-wrap:break-word">${cluster.repeat(8)}</p>`, width: 50, ctx: mockCtx(),
        });
        expect(lines.length).toBeGreaterThan(1);
        for (const line of lines) expect(line.text).toMatch(/^[^\p{M}]/u);
      }
    });
  });

  // Chrome wraps a URL at its query under every white-space that wraps (edge-url-pre-wrap-*).
  it.each(['normal', 'pre-wrap', 'break-spaces'])('%s breaks a word after "?"', (whiteSpace) => {
    const tree = block('div', [block('p', [textNode('aaaa?bbbb', { whiteSpace })], { whiteSpace })]);
    expect(getLines(doLayout(tree, 60))).toEqual(['aaaa?', 'bbbb']);
  });

  describe('oblique <angle> under 14deg', () => {
    // Chrome picks the upright face (a slnt axis takes the angle) and measures it upright;
    // @napi-rs/canvas draws the italic face. A canvas that measures it apart gets 'normal'.
    function canvasWith(obliqueRatio: number) {
      const ctx = mockCtx();
      const fonts: string[] = [];
      const measure = ctx.measureText.bind(ctx);
      ctx.measureText = (text: string) => {
        const m = measure(text);
        return { ...m, width: /oblique/.test(ctx.font) ? m.width * obliqueRatio : m.width } as TextMetrics;
      };
      ctx.fillText = () => { fonts.push(ctx.font); };
      return { ctx, fonts };
    }
    const draw = (style: string, obliqueRatio: number) => {
      const { ctx, fonts } = canvasWith(obliqueRatio);
      const result = layout({ html: `<p style="margin:0;font-size:16px;${style}">Hello world</p>`, width: 400, ctx });
      drawLayout({ layout: result, width: 400, ctx });
      return { fonts, width: collectTexts(result.layoutRoot).reduce((w, t) => w + t.width, 0) };
    };

    it('keeps the angle where the canvas measures it upright (Chrome)', () => {
      const { fonts } = draw('font-style:oblique 10deg', 1);
      expect(fonts.length).toBeGreaterThan(0);
      expect(fonts.every((f) => f.startsWith('oblique 10deg'))).toBe(true);
    });

    it('measures and draws upright where the canvas picks another face', () => {
      const { fonts, width } = draw('font-style:oblique 10deg', 0.9);
      expect(fonts.every((f) => !f.includes('oblique'))).toBe(true);
      expect(width).toBe(draw('', 1).width);
    });

    it('leaves 14deg and up alone: Chrome picks the italic face there too', () => {
      expect(draw('font-style:oblique 20deg', 0.9).fonts.every((f) => f.startsWith('oblique 20deg'))).toBe(true);
    });
  });

  describe('white-space: break-spaces', () => {
    // The opportunity is after a preserved space and it takes room, so a word wraps with its
    // first space (Chrome: "aaa bbb ccc" keeps "bbb" only once "bbb " fits).
    const lines = (text: string, width: number) => getLines(doLayout(block('div', [
      block('p', [textNode(text, { whiteSpace: 'break-spaces' })], { whiteSpace: 'break-spaces' }),
    ]), width));

    it('a word wraps with its first space', () => {
      expect(lines('aaa bbb ccc', 75)).toEqual(['aaa ', 'bbb ccc']);
    });

    it('a run of spaces breaks after any of them', () => {
      // Chrome, Arial 20px "aaa    bbb": "aaa  " / "  bbb" at 44.5px, "aaa   " / " bbb" at 50.5px.
      expect(lines('aaa    bbb', 50)).toEqual(['aaa  ', '  bbb']);
      expect(lines('aaa    bbb', 60)).toEqual(['aaa   ', ' bbb']);
    });
  });

  describe('inline box edges at a break', () => {
    // Chrome: the opportunity is AFTER a space, so an opening edge right before one stays with
    // the word it touches ("là<code> </code>chartà" wraps 2px later with border-left: 2px).
    it('an opening edge before white space stays with the word before it', () => {
      // "aa aaaaaa"=90 + padding 25 = 115 > 100: "aaaaaa" wraps with its edge.
      const tree = block('div', [block('p', [
        textNode('aa aaaaaa'), inline('span', [textNode(' ')], { paddingLeft: 25 }), textNode('bbb'),
      ])]);
      expect(getLines(doLayout(tree, 100)).map((line) => line.trim())).toEqual(['aa', 'aaaaaa', 'bbb']);
    });

    // EDGE_BEFORE_SPACE_MAX_CLOSES (flow.ts): current Chrome, one closing tag between still glues.
    it.each([[1, ['aa', 'aaaaaa', 'bbb']], [2, ['aa aaaaaa', 'bbb']]] as const)(
      'with %i closing tags before the edge', (closes, expected) => {
        let word = textNode('aaaaaa');
        for (let k = 0; k < closes; k++) word = inline('span', [word]);
        const tree = block('div', [block('p', [
          textNode('aa '), word, inline('span', [textNode(' ')], { paddingLeft: 25 }), textNode('bbb'),
        ])]);
        expect(getLines(doLayout(tree, 100)).map((line) => line.trim())).toEqual(expected);
      });

    it('before preserved white space the edge stays at any depth', () => {
      const pre = { whiteSpace: 'pre-wrap' } as const;
      const word = inline('span', [inline('span', [textNode('aaaaaa', pre)], pre)], pre);
      const tree = block('div', [block('p', [
        textNode('aa ', pre), word, inline('span', [textNode(' ', pre)], { paddingLeft: 25, ...pre }), textNode('bbb', pre),
      ], pre)]);
      expect(getLines(doLayout(tree, 100)).map((line) => line.trim())).toEqual(['aa', 'aaaaaa', 'bbb']);
    });

    // A word broken per character keeps the box edges inside it: an opening edge goes with
    // the character after it, a closing edge with the one before.
    it.each([
      ['an opening', [textNode('aaaa', { wordBreak: 'break-all' }), inline('span', [textNode('bbbb', { wordBreak: 'break-all' })], { paddingLeft: 10, wordBreak: 'break-all' })]],
      ['a closing', [inline('span', [textNode('aaaa', { wordBreak: 'break-all' })], { paddingRight: 10, wordBreak: 'break-all' }), textNode('bbbb', { wordBreak: 'break-all' })]],
    ] as const)('break-all keeps %s edge inside the word', (_kind, children) => {
      const root = doLayout(block('div', [block('p', [...children], { wordBreak: 'break-all' })]), 50);
      expect(getLines(root)).toEqual(['aaaa', 'bbbb']);
    });

    it('break-word counts the closing edge after the word', () => {
      // "aa" + <span pr=10>"bbbbb"</span> = 70 + 10 > 75: the last "b" fits alone, not with its edge.
      const bw = { overflowWrap: 'break-word' } as const;
      const tree = block('div', [block('p', [
        textNode('aa', bw), inline('span', [textNode('bbbbb', bw)], { paddingRight: 10, ...bw }), textNode(' c', bw),
      ], bw)]);
      expect(getLines(doLayout(tree, 75))).toEqual(['aabbbb', 'b c']);
    });

    it('a word continued into a padded box never breaks at the edge', () => {
      // "aaaa<span pl=5>bb</span>" is one word (65): Chrome wraps it whole, not after "aaaa".
      const tree = block('div', [block('p', [
        textNode('aa aaaa'), inline('span', [textNode('bb')], { paddingLeft: 5 }),
      ])]);
      expect(getLines(doLayout(tree, 90)).map((line) => line.trim())).toEqual(['aa', 'aaaabb']);
    });

    it('an opening edge before a word goes with that word', () => {
      const tree = block('div', [block('p', [
        textNode('aa aaaaaa '), inline('span', [textNode('bbb')], { paddingLeft: 25 }),
      ])]);
      expect(getLines(doLayout(tree, 100)).map((line) => line.trim())).toEqual(['aa aaaaaa', 'bbb']);
    });
  });

  describe('a too-wide word ending in punctuation', () => {
    // Chrome breaks the word where it stops fitting, before its comma too: "чалавецтва," at 32px
    // in a 137px box wraps as "чалавецтва" / ",".
    it.each([{ overflowWrap: 'break-word' }, { overflowWrap: 'anywhere' }, { wordBreak: 'break-word' }])(
      'breaks before the punctuation under %o', (style) => {
        // The measured case scaled to the mock (4.5 characters wide), the same lines in all three engines.
        const tree = block('div', [block('p', [textNode('aa aaaa. bb, cc', style)], style)]);
        expect(getLines(doLayout(tree, 45)).map((l) => l.trim())).toEqual(['aa', 'aaaa', '.', 'bb,', 'cc']);
      });
  });

  describe('a too-wide word after a line end', () => {
    // Chrome wraps at the line's own opportunity before it breaks the word (Blink
    // `HandleOverflow`): " SNOWBOARDING" under pre-wrap and break-word is " " / "SNOWBOARDI" /
    // "NG". A hanging space's line reports no text but keeps its height.
    const lines = (style: string, body: string) =>
      layout({ html: `<p style="margin:0;${style}">${body}</p>`, width: 45, ctx: mockCtx() })
        .lines.map((line) => `${line.bounds.y}:${line.text}`);
    const wrapped = ['16:abcd', '32:efgh', '48:ij'];
    const shared = ['0: abc', '16:defg', '32:hij'];

    it.each(['overflow-wrap:break-word', 'overflow-wrap:anywhere', 'word-break:break-word'])(
      'a preserved space takes a line of its own under %s', (wrap) => {
        expect(lines(`white-space:pre-wrap;${wrap}`, ' abcdefghij')).toEqual(wrapped);
      });

    it.each<[string, string, string, string[]]>([
      ['two spaces', 'white-space:pre-wrap', '  abcdefghij', wrapped],
      ['a tab', 'white-space:pre-wrap', '\tabcdefghij', wrapped],
      ['break-spaces', 'white-space:break-spaces', ' abcdefghij', ['0: ', ...wrapped]],
      ['a hard break', 'white-space:pre-wrap', 'x\n abcdefghij', ['0:x', '32:abcd', '48:efgh', '64:ij']],
      // The space's own white-space decides, not the block's.
      ['a pre-wrap span space in a collapsing block', '', '<span style="white-space:pre-wrap"> </span>abcdefghij', wrapped],
      ['an inline-block', '', '<span style="display:inline-block">x</span>abcdefghij', ['0:x', ...wrapped]],
      ['an inline-block and a space', '', '<span style="display:inline-block">x</span> abcdefghij', ['0:x', ...wrapped]],
    ])('wraps after %s', (_name, style, body, expected) => {
      expect(lines(`${style};overflow-wrap:break-word`, body)).toEqual(expected);
    });

    it.each<[string, string, string]>([
      ['a collapsible space after an opening edge', '', '<span style="padding-left:5px"> abcdefghij</span>'],
      ['a pre space', 'white-space:pre-wrap', '<span style="white-space:pre"> </span>abcdefghij'],
    ])('shares the line after %s', (_name, style, body) => {
      expect(lines(`${style};overflow-wrap:break-word`, body)).toEqual(shared);
    });
  });

  describe('a hanging space keeps its kern with the glyph before it', () => {
    // Every engine fits and aligns a line with its last glyph's advance kerned against the
    // space after it, under every white-space: Playfair "y " -1.04px at 40px in Chrome,
    // Firefox and WebKit; PT Sans ", " -0.078em. This ctx kerns ", " by -3px.
    const lines = (html: string, width: number) =>
      layout({ html, width, ctx: kerningCtx(', ') }).lines.map((line) => line.text.trim());

    it.each(['normal', 'pre-wrap'])('a word fits on its kerned width under %s', (whiteSpace) => {
      // "aa bbbb," sums to 80px, 77px kerned against its space.
      expect(lines(`<p style="margin:0;white-space:${whiteSpace}">aa bbbb, cc</p>`, 78)).toEqual(['aa bbbb,', 'cc']);
      expect(lines(`<p style="margin:0;white-space:${whiteSpace}">aa bbbb, cc</p>`, 76)).toEqual(['aa', 'bbbb,', 'cc']);
    });

    it('a too-wide word keeps its closing punctuation on its kerned width', () => {
      // "bbbbbb," is 70px, 67px kerned: it fits a 68px line whole.
      expect(lines('<p style="margin:0;word-break:break-word">aa bbbbbb, cc</p>', 68)).toEqual(['aa', 'bbbbbb,', 'cc']);
    });

    it('the line it ends is as wide as its kerned advance', () => {
      const result = layout({ html: '<p style="margin:0">aa bbbb, cc</p>', width: 78, ctx: kerningCtx(', ') });
      expect(result.lines[0].bounds.width).toBe(77);
    });

    it('a line whose trailing space would show fits on its unkerned advance', () => {
      // Blink: "aa bbbb," needs its 80px when not start-aligned, or under paint on the space.
      expect(lines('<p style="margin:0;text-align:center">aa bbbb, cc</p>', 78)).toEqual(['aa', 'bbbb, cc']);
      expect(lines('<p style="margin:0;text-align:right">aa bbbb, cc</p>', 80)).toEqual(['aa bbbb,', 'cc']);
      expect(lines('<p style="margin:0"><u>aa bbbb, cc</u></p>', 78)).toEqual(['aa', 'bbbb, cc']);
      expect(lines('<p style="margin:0"><span style="background:yellow">aa bbbb, cc</span></p>', 78)).toEqual(['aa', 'bbbb, cc']);
      // The line's own block painting a border or background shows it too; an ancestor's does not.
      expect(lines('<p style="margin:0;border-right:1px solid transparent">aa bbbb, cc</p>', 79)).toEqual(['aa', 'bbbb, cc']);
      expect(lines('<p style="margin:0;background:yellow">aa bbbb, cc</p>', 78)).toEqual(['aa', 'bbbb, cc']);
      expect(lines('<div style="background:yellow"><p style="margin:0">aa bbbb, cc</p></div>', 78)).toEqual(['aa bbbb,', 'cc']);
    });

    it('min-content keeps the kern wherever the space would show', () => {
      // Chrome's min-content of "ab glory cd" is "glory" kerned, centred and underlined alike:
      // an inline-block shrunk to it is 47px here.
      const html = '<div><span style="display:inline-block;text-align:center;text-decoration:underline">bbbb, cc</span></div>';
      expect(collectInlineBoxes(layout({ html, width: 5, ctx: kerningCtx(', ') }).layoutRoot)[0]?.width).toBe(47);
    });

    it('a collapsible space ending the paragraph or a line before <br> has no kern', () => {
      // Chrome strips it before it shapes (Playfair 40px "ab say ": 110.125px, 109.09 kerned);
      // pre-wrap keeps it, kerned.
      const width = (inner: string, style = '') => collectInlineBoxes(layout({
        html: `<div><span style="display:inline-block;${style}">${inner}</span></div>`, width: 500, ctx: kerningCtx(', '),
      }).layoutRoot)[0]?.width;
      expect(width('aa bbbb, ')).toBe(80);
      expect(width('<u>aa bbbb, </u>')).toBe(80);
      expect(width('aa bbbb, <br>cc')).toBe(80);
      expect(width('aa bbbb, ', 'white-space:pre-wrap')).toBe(87);
      expect(layout({ html: '<p style="margin:0">aa bbbb, </p>', width: 200, ctx: kerningCtx(', ') }).lines[0].bounds.width).toBe(80);
    });
  });

  describe('kerning across an element edge (`continuesShaping`)', () => {
    // Chrome and Firefox shape same-font runs as one string across an element edge (Arimo
    // "A<span>V</span>" -7.42px at 100px), not across an inline edge with width, a different
    // letter-spacing, kerning or vertical-align, a bidi isolate, nor in Chrome a different
    // word-spacing. This ctx kerns "AV" (and "-V") by -3px.
    const xOf = (html: string, text: string) =>
      collectTexts(layout({ html: `<p style="margin:0">${html}</p>`, width: 400, ctx: kerningCtx('AV', '-V', ', ') }).layoutRoot)
        .find((t) => t.text === text)?.x;

    it('a same-font run continues the kerning of the one before it', () => {
      expect(xOf('A<span style="color:red">V</span><b>x</b>', 'x')).toBe(17);
      expect(xOf('<u>A</u>V<b>x</b>', 'x')).toBe(17);
    });

    it('a break opportunity inside a word keeps the shaping', () => {
      expect([xOf('A&shy;V<b>x</b>', 'x'), xOf('A&#8203;V<b>x</b>', 'x'), xOf('A-V<b>x</b>', 'x')]).toEqual([17, 17, 27]);
    });

    it.each([
      ['an inline edge with width', 'A<span style="padding-left:2px">V</span><b>x</b>', 22],
      ['a different letter-spacing', 'A<span style="letter-spacing:0.5px">V</span><b>x</b>', 20.5],
      ['a different kerning', 'A<span style="font-kerning:none">V</span><b>x</b>', 20],
      ['a vertical-align shift', 'A<span style="vertical-align:2px">V</span><b>x</b>', 20],
      ['a bidi isolate', 'A<span dir="ltr">V</span><b>x</b>', 20],
      ['a different word-spacing', 'A<span style="word-spacing:2px">V</span><b>x</b>', 20],
    ])('not across %s', (_, html, x) => {
      expect(xOf(html, 'x')).toBe(x);
    });

    it('a space after an element edge keeps the kern into it at a line end', () => {
      const { lines } = layout({ html: '<p style="margin:0">aa <u>bbbb,</u> cc</p>', width: 78, ctx: kerningCtx('AV', ', ') });
      expect(lines.map((line) => line.text.trim())).toEqual(['aa bbbb,', 'cc']);
    });
  });

  describe('a kern sits on the glyph before the pair', () => {
    // measureAfter books a pair's kern on the later piece; every DOM, like HarfBuzz, books it on
    // the earlier glyph, so the later run starts that much sooner (Arial " A" -0.88px at 16px).
    // Runs painted one by one (Gecko, WebKit, vector consumers) need the DOM's placement. This
    // ctx kerns " A", "AV" and ", " by -3px.
    const ctx = () => kerningCtx(' A', 'AV', ', ');
    const runs = (html: string) => collectTexts(layout({ html: `<p style="margin:0">${html}</p>`, width: 400, ctx: ctx() }).layoutRoot)
      .map((t) => [t.text, t.x, t.width]);

    it('after a space', () => {
      expect(runs('aa Axx')).toEqual([['aa', 0, 20], [' ', 20, 7], ['Axx', 27, 30]]);
    });

    it('before a space', () => {
      expect(runs('aa bbbb, cc')).toEqual([['aa', 0, 20], [' ', 20, 10], ['bbbb,', 30, 47], [' ', 77, 10], ['cc', 87, 20]]);
    });

    it('across an element edge', () => {
      expect(runs('A<span style="color:red">V</span>x')).toEqual([['A', 0, 7], ['V', 7, 10], ['x', 17, 10]]);
    });

    it('on the first piece of a word split mid-line', () => {
      // break-all fills the line: "A" is measured after its space, as the whole word was.
      const result = layout({ html: '<p style="margin:0;word-break:break-all">aa Axxxxxxx</p>', width: 60, ctx: ctx() });
      expect(result.lines.map((line) => line.text.trim())).toEqual(['aa Axx', 'xxxxx']);
      expect(result.lines[0].bounds.width).toBe(57);
      expect(collectTexts(result.layoutRoot).find((t) => t.text.startsWith('A'))?.x).toBe(27);
      // A pair inside the split word books its kern on its first glyph too.
      const inner = layout({ html: '<p style="margin:0;word-break:break-all">aa xxAVxxxxxxx</p>', width: 100, ctx: ctx() });
      const run = (text: string) => collectTexts(inner.layoutRoot).find((t) => t.text === text);
      expect([run('A')?.x, run('A')?.width, run('V')?.x, run('V')?.width]).toEqual([50, 7, 57, 10]);
      // A later piece starting with the same letter keeps its place.
      const later = layout({ html: '<p style="margin:0;word-break:break-all">aa AxAxxxxx</p>', width: 60, ctx: ctx() });
      expect(collectTexts(later.layoutRoot).filter((t) => t.text === 'A').map((t) => t.x)).toEqual([27, 47]);
    });

    it('where an inline background starts', () => {
      const span = collectInlineBoxes(layout({
        html: '<p style="margin:0">A<span style="background:yellow">V</span></p>', width: 400, ctx: ctx(),
      }).layoutRoot)[0];
      expect([span?.x, span?.width]).toEqual([7, 10]);
    });
  });

  describe('no kern joins a word to the script run before it', () => {
    // A space, digit or dash takes the script of the last letter before it (UAX #24), across
    // element edges and tabs, and every engine shapes each script run apart: Chrome places
    // "Arial" after "こんにちは ", "Привет ", "Привет — " or "Привет<b> " unkerned (Arial 40px:
    // a 11.11px space, 8.91 after Latin), and its canvas measures it so. This ctx kerns " A"
    // by -3px only where the space shapes with Latin; a ")" takes its "("'s script.
    const cyrillicBefore = (text: string) => {
      let script = '';
      const open: string[] = [];
      for (const char of text) {
        if (char === '(') open.push(script);
        else if (char === ')') script = open.pop() || script;
        else if (/\p{L}/u.test(char)) script = /\p{sc=Cyrillic}/u.test(char) ? 'cyrillic' : 'latin';
      }
      return script === 'cyrillic';
    };
    const ctx = () => {
      const c = mockCtx();
      const measure = c.measureText.bind(c);
      c.measureText = (s: string) => {
        const m = measure(s);
        let kern = 0;
        for (let at = s.indexOf(' A'); at >= 0; at = s.indexOf(' A', at + 1)) {
          if (!cyrillicBefore(s.slice(0, at))) kern += 3;
        }
        return kern ? { ...m, width: m.width - kern, actualBoundingBoxRight: m.width - kern } : m;
      };
      return c;
    };
    const run = (html: string, width = 400, style = '') => {
      const result = layout({ html: `<p style="margin:0;${style}">${html}</p>`, width, ctx: ctx() });
      const a = collectTexts(result.layoutRoot).find((t) => t.text.startsWith('A'));
      return [a?.x, a?.width];
    };

    it.each([
      ['a space', 'бб Axx', 30],
      ['a dash', 'бб — Axx', 50],
      ['digits', 'бб 12 Axx', 60],
      ['an element edge to another font', 'бб<b> Axx</b>', 30],
    ])('after %s', (name, html, x) => {
      expect(run(html)).toEqual([x, 30]);
    });

    it('after a tab', () => {
      expect(run('бб\t Axx', 400, 'white-space:pre-wrap')).toEqual([90, 30]);
    });

    it('on the first piece of a word split mid-line', () => {
      const result = layout({ html: '<p style="margin:0;word-break:break-all">бб Axxxxxxx</p>', width: 60, ctx: ctx() });
      expect(result.lines.map((line) => [line.text.trim(), line.bounds.width])).toEqual([['бб Axx', 60], ['xxxxx', 50]]);
    });

    it('while a Latin word keeps it', () => {
      expect(run('aa — Axx')).toEqual([47, 30]);
    });

    it('after a closing bracket, by the script its opener follows', () => {
      // Chrome (ScriptRunIterator): "word (Привет) Arial" kerns " A", "Привет (word) Arial" not.
      expect(run('aa (бб) Axx')).toEqual([77, 30]);
      expect(run('бб (aa) Axx')).toEqual([80, 30]);
    });
  });

  describe('a word starting a line has no kern from the text before the break', () => {
    // Chrome and Firefox shape a line's first word alone: Arial " A" -2.21px at 40px moves
    // the rest of that line, measured in both DOMs, as do Merriweather "-t" -6.65px and Arimo
    // "A&shy;V" -7.41px at 100px in Chrome. WebKit never kerns a space. This ctx kerns " A",
    // "-A" and "mA" by -3px.
    const result = (html: string, width: number) =>
      layout({ html: `<p style="margin:0">${html}</p>`, width, ctx: kerningCtx(' A', '-A', 'mA') });
    const zzX = (html: string, width: number) => collectTexts(result(html, width).layoutRoot).find((t) => t.text === 'zz')?.x;

    it('its line holds it at its own width', () => {
      expect(result('mmmmm Axx zz', 60).lines.map((line) => line.text.trim())).toEqual(['mmmmm', 'Axx zz']);
      expect(zzX('mmmmm Axx zz', 60)).toBe(40);
      // "Axx zz" is 60px there, 57px had "Axx" kept its kern.
      expect(result('mmmmm Axx zz', 58).lines.map((line) => line.text.trim())).toEqual(['mmmmm', 'Axx', 'zz']);
    });

    it('after a hyphen, a soft hyphen or a zero-width space too', () => {
      expect(result('mmmmm-Axx zz', 60).lines.map((line) => line.text.trim())).toEqual(['mmmmm-', 'Axx zz']);
      expect([zzX('mmmmm-Axx zz', 60), zzX('mmmmm&shy;Axx zz', 60), zzX('mmmmm&#8203;Axx zz', 60)]).toEqual([40, 40, 40]);
    });

    it('mid-line it keeps the kern', () => {
      expect(zzX('aa Axx zz', 200)).toBe(67);
    });

    it('an overflow-wrap cut that starts a line fits it on its own width', () => {
      // "Axxxxx" is 60px alone, 57 kerned after the space: the cut after the emergency wrap
      // is chosen alone, so no line overflows 58px.
      const { lines } = layout({ html: '<p style="margin:0;overflow-wrap:break-word">mm Axxxxxxxxxx</p>', width: 58, ctx: kerningCtx(' A') });
      expect(lines.map((line) => line.text.trim())).toEqual(['mm', 'Axxxx', 'xxxxx', 'x']);
      expect(Math.max(...lines.map((line) => line.bounds.width))).toBeLessThanOrEqual(58);
    });

    it('a too-wide word shares its line with the opening edge before it', () => {
      // Chrome, Arial 20px at 57px: "aaa" / padding + "LON" / "GLON"…, no line of padding alone.
      for (const wrap of ['overflow-wrap:break-word', 'overflow-wrap:anywhere']) {
        const { lines } = layout({
          html: `<p style="margin:0;${wrap}">aaa <span style="padding-left:6px">LONGLONGLONGLONG</span></p>`, width: 57, ctx: mockCtx(),
        });
        expect(lines.map((line) => line.text.trim()), wrap).toEqual(['aaa', 'LONGL', 'ONGLO', 'NGLON', 'G']);
        expect(Math.max(...lines.map((line) => line.bounds.width)), wrap).toBeLessThanOrEqual(57);
      }
    });

    it('a too-wide word continued across elements, or inside nested edges, gets no edge-only line', () => {
      const lines = (html: string) => layout({ html: `<p style="margin:0;overflow-wrap:break-word">${html}</p>`, width: 50, ctx: mockCtx() })
        .lines.map((line) => line.text.trim());
      expect(lines('foo <span style="padding-left:10px">aa</span>aaaaaaaaaaaa')).toEqual(['foo', 'aaaa', 'aaaaa', 'aaaaa']);
      expect(lines('<span style="padding-left:5px"><span style="padding-left:5px">aaaaaaaaaaaaaa</span></span>'))
        .toEqual(['aaaa', 'aaaaa', 'aaaaa']);
    });

    it('measuring the word after an opening edge does not wrap the line', () => {
      const html = '<p style="margin:0;overflow-wrap:break-word">a <span style="padding-left:2px;letter-spacing:30px">bbbbbbb</span></p>';
      expect(layout({ html, width: 105, ctx: mockCtx() }).lines.map((line) => line.text.trim())).toEqual(['a', 'bb', 'bb', 'bb', 'b']);
    });

    it('a piece of a word broken across lines too', () => {
      // "AVA" / "VAV" / "AV": line 2 is "V" alone + "AV" kerned, 27px, not 24 (Chrome, Arimo
      // 100px "AV" -7.42px, under each of these).
      for (const style of ['overflow-wrap:break-word', 'word-break:break-all', 'overflow-wrap:anywhere']) {
        const { lines } = layout({ html: `<p style="margin:0;${style}">AVAVAVAV zz</p>`, width: 30, ctx: kerningCtx('AV') });
        expect(lines.map((line) => line.text.trim()), style).toEqual(['AVA', 'VAV', 'AV', 'zz']);
        expect(lines[1].bounds.width, style).toBe(27);
      }
    });
  });

  describe('overflow-wrap anywhere', () => {
    // CSS Text 3: `word-break: break-word` is `overflow-wrap: anywhere` with `word-break: normal`.
    it.each([{ overflowWrap: 'anywhere' }, { wordBreak: 'break-word' }])('breaks a long word under %o too', style => {
      const tree = block('div', [block('p', [textNode('abcdefghij', style)])]);
      expect(getLines(doLayout(tree, 35))).toEqual(['abc', 'def', 'ghi', 'j']);
    });
  });

  // ─── Margin collapsing ─────────────────────────────────────────────

  describe('Margin collapsing', () => {
    it('collapses sibling margins — takes larger', () => {
      // Two paragraphs: first has marginBottom=20, second has marginTop=10
      // Collapsed margin = max(20, 10) = 20, not 30
      const tree = block('div', [
        block('p', [textNode('A')], { marginBottom: 20 }),
        block('p', [textNode('B')], { marginTop: 10 }),
      ]);
      const root = doLayout(tree, 200);
      const texts = collectTexts(root);
      const yA = texts.find(t => t.text === 'A')!.y;
      const yB = texts.find(t => t.text === 'B')!.y;
      // Line height is 20, so B baseline should be at A_baseline + 20 (lineHeight) + 20 (collapsed margin)
      expect(yB - yA).toBe(40);
    });

    it('collapses sibling margins — equal margins', () => {
      const tree = block('div', [
        block('p', [textNode('A')], { marginBottom: 15 }),
        block('p', [textNode('B')], { marginTop: 15 }),
      ]);
      const root = doLayout(tree, 200);
      const texts = collectTexts(root);
      const yA = texts.find(t => t.text === 'A')!.y;
      const yB = texts.find(t => t.text === 'B')!.y;
      // Collapsed margin = max(15, 15) = 15
      expect(yB - yA).toBe(35); // 20 (lineHeight) + 15 (margin)
    });

    it('applies a negative block margin before preserved inline whitespace', () => {
      const tree = block('ul', [
        block('li', [textNode('A')], { display: 'list-item', marginBottom: -6 }),
        textNode(' ', { display: 'inline', whiteSpace: 'pre-wrap' }),
        block('li', [textNode('B')], { display: 'list-item' }),
      ], { whiteSpace: 'pre-wrap' });
      const texts = collectTexts(doLayout(tree, 200));
      const yA = texts.find(t => t.text === 'A')!.y;
      const yB = texts.find(t => t.text === 'B')!.y;

      // A and the preserved-space line are each 20px tall. The -6px margin
      // pulls that anonymous inline line, and therefore B, upward by 6px.
      expect(yB - yA).toBe(34);
    });

    // CSS 2.1 §8.3.1 applies to every block in normal flow, not to a tag
    // allowlist. tests/margin-collapse-parity.test.ts proves each rule
    // against the browser; these pin the arithmetic.
    function gap(tree: StyledNode): number {
      const texts = collectTexts(doLayout(tree, 200));
      return texts.find(t => t.text === 'B')!.y - texts.find(t => t.text === 'A')!.y;
    }

    it("a last child's bottom margin collapses through a plain div", () => {
      expect(gap(block('div', [
        block('div', [block('p', [textNode('A')], { marginBottom: 16 })]),
        block('p', [textNode('B')], { marginTop: 16 }),
      ]))).toBe(36); // 20 line + 16, not 32
    });

    it("a first child's top margin collapses through a plain div", () => {
      expect(gap(block('div', [
        block('p', [textNode('A')], { marginBottom: 10 }),
        block('div', [block('p', [textNode('B')], { marginTop: 30 })], { marginTop: 5 }),
      ]))).toBe(50); // 20 + max(10, 5, 30)
    });

    it('an empty block collapses its own margins with its neighbours', () => {
      expect(gap(block('div', [
        block('p', [textNode('A')], { marginBottom: 16 }),
        block('p', [], { marginTop: 16, marginBottom: 16 }),
        block('p', [textNode('B')], { marginTop: 16 }),
      ]))).toBe(36); // one 16px margin, not 48
    });

    it('padding on the parent stops the collapse', () => {
      expect(gap(block('div', [
        block('div', [block('p', [textNode('A')], { marginBottom: 16 })], { paddingBottom: 1 }),
        block('p', [textNode('B')], { marginTop: 16 }),
      ]))).toBe(53); // 20 + 16 inside + 1 padding + 16
    });

    it('collapses a set of margins to max positive plus min negative', () => {
      expect(gap(block('div', [
        block('p', [textNode('A')], { marginBottom: 10 }),
        block('div', [block('p', [textNode('B')], { marginTop: 20 })], { marginTop: -5 }),
      ]))).toBe(35); // 20 + (20 - 5); pairwise folding gave 40
    });
  });

  // ─── Padding and borders ───────────────────────────────────────────

  describe('Padding and borders', () => {
    it('padding offsets content', () => {
      const tree = block('div', [
        block('p', [textNode('A')], { paddingLeft: 20, paddingTop: 10 }),
      ]);
      const root = doLayout(tree, 200);
      const texts = collectTexts(root);
      expect(texts[0].x).toBe(20);
    });

    it('padding reduces content width for wrapping', () => {
      // Container 100px, padding 30px each side → content width = 40px
      // "Hello World" = 110px → wraps
      const tree = block('div', [
        block('p', [textNode('Hello World')], { paddingLeft: 30, paddingRight: 30 }),
      ]);
      const root = doLayout(tree, 100);
      const lines = getLines(root);
      expect(lines).toEqual(['Hello', 'World']);
    });
  });

  // ─── Text transform ────────────────────────────────────────────────

  describe('Text transform', () => {
    it('uppercase', () => {
      // textTransform is on the text node style (inherited from parent in real pipeline)
      const tree = block('div', [
        block('p', [textNode('hello', { textTransform: 'uppercase' })]),
      ]);
      const root = doLayout(tree, 200);
      const texts = collectTexts(root);
      expect(texts[0].text).toBe('HELLO');
    });

    it('lowercase', () => {
      const tree = block('div', [
        block('p', [textNode('HELLO', { textTransform: 'lowercase' })]),
      ]);
      const root = doLayout(tree, 200);
      const texts = collectTexts(root);
      expect(texts[0].text).toBe('hello');
    });

    it('capitalize', () => {
      const tree = block('div', [
        block('p', [textNode('hello world', { textTransform: 'capitalize' })]),
      ]);
      const root = doLayout(tree, 200);
      const texts = collectTexts(root);
      const allText = texts.map(t => t.text).join('');
      expect(allText).toContain('Hello');
      expect(allText).toContain('World');
    });

    it('capitalize does not break on a mid-word apostrophe', () => {
      // UAX#29: "o'clock" is one word → "O'clock", not "O'Clock".
      const tree = block('div', [
        block('p', [textNode("o'clock don't", { textTransform: 'capitalize' })]),
      ]);
      const allText = collectTexts(doLayout(tree, 300)).map(t => t.text).join('');
      expect(allText).toContain("O'clock");
      expect(allText).toContain("Don't");
    });

    it('capitalize still breaks on hyphen and punctuation', () => {
      const tree = block('div', [
        block('p', [textNode('test-case (paren)', { textTransform: 'capitalize' })]),
      ]);
      const allText = collectTexts(doLayout(tree, 300)).map(t => t.text).join('');
      expect(allText).toContain('Test-Case');
      expect(allText).toContain('(Paren)');
    });

    it('capitalize keeps word context across inline runs', () => {
      const cap = { textTransform: 'capitalize' };
      const tree = block('div', [
        block('p', [
          inline('span', [textNode('he', cap)], cap),
          textNode('ll', { textTransform: 'none' }),
          textNode('o go:', cap),
          inline('span', [textNode('home', cap)], cap),
          textNode(' 😀world', cap),
        ]),
      ]);
      const allText = collectTexts(doLayout(tree, 600)).map(t => t.text).join('');
      expect(allText).toBe('Hello Go:Home 😀World');
    });

    it('capitalize treats an opening apostrophe as a word boundary', () => {
      const tree = block('div', [
        block('p', [textNode("'hello' and o'clock", { textTransform: 'capitalize' })]),
      ]);
      const allText = collectTexts(doLayout(tree, 300)).map(t => t.text).join('');
      expect(allText).toBe("'Hello' And O'clock");
    });
  });

  // ─── Pre-wrap / newlines ───────────────────────────────────────────

  describe('Whitespace modes', () => {
    it('pre-wrap preserves newlines', () => {
      const tree = block('div', [
        block('p', [textNode('line1\nline2')], { whiteSpace: 'pre-wrap' }),
      ]);
      const root = doLayout(tree, 200);
      const lines = getLines(root);
      expect(lines).toEqual(['line1', 'line2']);
    });

    it('br forces line break', () => {
      const tree = block('div', [
        block('p', [
          textNode('before'),
          textNode('\n'), // br becomes \n text node
          textNode('after'),
        ]),
      ]);
      const root = doLayout(tree, 200);
      const lines = getLines(root);
      expect(lines).toEqual(['before', 'after']);
    });

    it.each(['pre', 'pre-wrap'])('%s includes inherited trailing spaces in centered line width', (whiteSpace) => {
      const html = `<p style="margin:0;white-space:${whiteSpace};text-align:center">Calcium \nAfter</p>`;
      expect(layout({ html, width: 200, ctx: mockCtx() }).lines[0].bounds.x).toBe(60);
    });

    it('trims up to the last preserved space across spans', () => {
      const html = '<p><span style="white-space:pre-wrap">ab  </span> <br>c</p>';
      expect(layout({ html, width: 200, ctx: mockCtx() }).lines[0].bounds.width).toBe(40);
    });

    // Tab stops (css-text-3 §tab-size, verified against Chrome):
    // interval = tab-size(8) × (space advance + letter-spacing + word-spacing)
    // computed from the BLOCK's style; when the next stop is closer than
    // half a space width (without spacing), the tab skips to the following stop.
    it('tab advances to the next 8-space tab stop', () => {
      // "ab" = 20 → interval 8 × 10 = 80 → "cd" starts at 80
      const tree = block('div', [
        block('p', [textNode('ab\tcd', { whiteSpace: 'pre-wrap' })], { whiteSpace: 'pre-wrap' }),
      ]);
      const cd = collectTexts(doLayout(tree, 400)).find(t => t.text === 'cd');
      expect(cd!.x).toBe(80);
    });

    it('tab interval includes letter-spacing', () => {
      // char = 10 + 5 → interval 8 × 15 = 120; "ab" = 30 → "cd" at 120
      const tree = block('div', [
        block('p', [textNode('ab\tcd', { whiteSpace: 'pre-wrap', letterSpacing: 5 })],
          { whiteSpace: 'pre-wrap', letterSpacing: 5 }),
      ]);
      const cd = collectTexts(doLayout(tree, 600)).find(t => t.text === 'cd');
      expect(cd!.x).toBe(120);
    });

    it('tab skips to following stop when next stop is closer than half a space', () => {
      // Block letter-spacing 5 → interval 120; skip threshold = 10/2 = 5.
      // Prefix: span(ls:1) "aaaa" = 44 + span(ls:5) "bbbbb" = 75 → pos 119.
      // Distance to stop 120 is 1 < 5 → tab jumps to 240.
      const tree = block('div', [
        block('p', [
          inline('span', [textNode('aaaa', { whiteSpace: 'pre-wrap', letterSpacing: 1 })], { letterSpacing: 1 }),
          inline('span', [textNode('bbbbb', { whiteSpace: 'pre-wrap', letterSpacing: 5 })], { letterSpacing: 5 }),
          textNode('\tcd', { whiteSpace: 'pre-wrap', letterSpacing: 5 }),
        ], { whiteSpace: 'pre-wrap', letterSpacing: 5 }),
      ]);
      const cd = collectTexts(doLayout(tree, 600)).find(t => t.text === 'cd');
      expect(cd!.x).toBe(240);
    });

    it('tab at font-size 0 advances nothing (no NaN from x % 0)', () => {
      // Widths scale with the font here: a 0px space makes the stop interval 0.
      const tree = block('div', [
        block('p', [textNode('ab\tcd', { whiteSpace: 'pre-wrap', fontSize: 0 })],
          { whiteSpace: 'pre-wrap', fontSize: 0 }),
      ]);
      const { root } = buildLayoutTree(recordingCtx().ctx, tree, 400);
      const cd = collectTexts(root).find(t => t.text === 'cd');
      expect(cd!.x).toBe(0);
    });

    it('pre-wrap: trailing space at a soft wrap is trimmed (hangs)', () => {
      // "aa bb cc" at width 60 must wrap to 2 lines, not 3 — the trailing
      // space before the wrap must not become its own empty line.
      const tree = block('div', [
        block('p', [textNode('aa bb cc')],
          { whiteSpace: 'pre-wrap', textAlign: 'center' }),
      ]);
      expect(getLines(doLayout(tree, 60)).length).toBe(2);
    });
  });

  // ─── Block height ──────────────────────────────────────────────────

  describe('Block height', () => {
    it('empty block has zero content height', () => {
      const tree = block('div', [
        block('p', []),
      ]);
      const root = doLayout(tree, 200);
      expect(root.height).toBe(0);
    });

    it('empty block with padding has padding height', () => {
      const tree = block('div', [
        block('p', [], { paddingTop: 10, paddingBottom: 5 }),
      ]);
      const root = doLayout(tree, 200);
      // The p box should have height = paddingTop + paddingBottom = 15
      const pBox = root.children.find(c => c.type === 'box') as LayoutBox;
      expect(pBox.height).toBe(15);
    });

    it('minHeight is respected', () => {
      const tree = block('div', [
        block('p', [textNode('A')], { minHeight: 100 }),
      ]);
      const root = doLayout(tree, 200);
      const pBox = root.children.find(c => c.type === 'box') as LayoutBox;
      expect(pBox.height).toBe(100);
    });

    it('minHeight is respected on a flex container', () => {
      const html = '<div style="display:flex;min-height:100px"><div>a</div></div>';
      expect(layout({ html, width: 200, ctx: mockCtx() }).height).toBe(100);
    });

    it('a block with font-size 0 has no strut, and the blocks after it keep their place', () => {
      // Chrome: the zero-size block is as tall as its line-height; the wrapper hack
      // (`font-size:0` around sized spans) is as tall as the spans' line.
      const { height, lines } = layout({
        html: '<p style="margin:0">before</p><p style="margin:0;font-size:0;line-height:20px">hidden</p><p style="margin:0">after</p>',
        width: 200, ctx: mockCtx(),
      });
      expect(height).toBe(16 + 20 + 16);
      // The zero-size line's baseline sits in the middle of its 20px line box.
      expect(lines.map((l) => l.y)).toEqual([12, 26, 48]);
      const hack = layout({ html: '<div style="font-size:0"><span style="font-size:16px">a</span> <span style="font-size:16px">b</span></div>', width: 200, ctx: mockCtx() });
      expect(hack.height).toBe(16);
    });
  });

  // ─── Flex layout ───────────────────────────────────────────────────

  describe('Flex layout', () => {
    // 10px per character (mocked measureText), so 'A' is a 10px max-content
    // item and 'AAAAA' is a 50px one.
    const flexRow = (
      children: ReturnType<typeof block>[],
      style: Record<string, unknown> = {},
    ) => {
      const root = doLayout(
        block('div', [block('div', children, { display: 'flex', flexDirection: 'row', ...style })]),
        200,
      );
      const flexBox = root.children[0] as LayoutBox;
      return (flexBox.children.filter(c => c.type === 'box') as LayoutBox[])
        .map((box) => box.width);
    };

    it('leaves items at their content width when nothing can grow', () => {
      expect(flexRow([
        block('div', [textNode('A')]),
        block('div', [textNode('B')]),
      ])).toEqual([10, 10]);
    });

    it('flex-grow shares only the FREE space, over the content widths', () => {
      expect(flexRow([
        block('div', [textNode('A')], { flexGrow: 1 }),
        block('div', [textNode('B')], { flexGrow: 3 }),
      ])).toEqual([55, 145]); // 10 + 180/4, 10 + 3 x 180/4
    });

    it('a zero flex-basis drops the content width out of the split', () => {
      expect(flexRow([
        block('div', [textNode('A')], { flexGrow: 1, flexBasis: 0 }),
        block('div', [textNode('B')], { flexGrow: 3, flexBasis: 0 }),
      ])).toEqual([50, 150]);
    });

    it('shrinks in proportion to the base size when the bases overflow', () => {
      // Bases 300 and 100 over a 200px row: each keeps 200/400 of its base.
      expect(flexRow([
        block('div', [textNode('AAAAA BBBBB CCCCC')], { flexBasis: 300 }),
        block('div', [textNode('B')], { flexBasis: 100 }),
      ])).toEqual([150, 50]);
    });

    it('freezes a shrinking item at its min-content width, and overflows', () => {
      // The 20-character word cannot break, so item 0 stops shrinking at 200
      // and item 1 gives up everything it has left down to its own minimum —
      // 210 over a 200px row, which is what native flex items do too.
      expect(flexRow([
        block('div', [textNode('AAAAAAAAAAAAAAAAAAAA')], { flexBasis: 300 }),
        block('div', [textNode('B')], { flexBasis: 100 }),
      ])).toEqual([200, 10]);
    });

    // A lone item with `flex-basis: 0` and no grow freezes at its automatic
    // minimum, so its width IS the min-content width the flex algorithm sees.
    // These trees are post-resolution, so the style goes on the text node too
    // — that is where the word breaker reads it from.
    const minContentWidth = (text: string, style: Partial<ResolvedStyle> = {}) =>
      flexRow([block('div', [textNode(text, style)], { flexBasis: 0, ...style })])[0];

    it('min-content is the widest unbreakable unit', () => {
      expect(minContentWidth('AAAAA BBBBB')).toBe(50);
    });

    it('overflow-wrap: break-word does not lower min-content', () => {
      expect(minContentWidth('AAAAA BBBBB', { overflowWrap: 'break-word' })).toBe(50);
    });

    // Chrome, Firefox and WebKit: one character wide, where break-word keeps the word.
    it.each([{ overflowWrap: 'anywhere' }, { wordBreak: 'break-word' }])('%o lowers min-content', style => {
      expect(minContentWidth('AAAAA BBBBB', style)).toBe(10);
    });

    it.each(['normal', 'break-word'] as const)('word-break: break-all lowers min-content with overflow-wrap: %s', overflowWrap => {
      expect(minContentWidth('AAAAA BBBBB', { wordBreak: 'break-all', overflowWrap })).toBe(10);
    });

    it.each(['normal', 'break-all'] as const)('min-content keeps cross-style word-break: %s', wordBreak => {
      const style = { overflowWrap: 'break-word' as const, wordBreak };
      expect(flexRow([block('div', [
        textNode('AA', style), inline('b', [textNode('AAA', style)], style),
      ], { flexBasis: 0, ...style })])).toEqual([wordBreak === 'break-all' ? 10 : 50]);
    });

    it('a zero-width final flow still uses overflow-wrap: break-word', () => {
      const style = { overflowWrap: 'break-word' as const };
      expect(getLines(doLayout(block('div', [textNode('abc', style)], style), 0)))
        .toEqual(['a', 'b', 'c']);
    });

    it('white-space: nowrap makes min-content the whole line', () => {
      expect(minContentWidth('AAAAA BBBBB', { whiteSpace: 'nowrap' })).toBe(110);
    });

    // Max-content, min-content and the layout read ONE prepared copy of the
    // item's text, in that order. A tab's width is where a flow put it, so
    // no flow may leave it behind: had max-content (tab after "ab" at 20 →
    // advance 60) kept its width, min-content would take 60 as the interval
    // and hang the tab 40 wide instead of reaching the stop at 80.
    it('a tab is placed afresh by every sizing pass', () => {
      // Bases 100 and 300 over 200: item 0 would shrink to 50, so it freezes
      // at its min-content, "ab" + the tab hanging to the stop at 80.
      expect(flexRow([
        block('div', [textNode('ab\tcd', { whiteSpace: 'break-spaces' })], { whiteSpace: 'break-spaces' }),
        block('div', [textNode('B')], { flexBasis: 300 }),
      ])).toEqual([80, 120]);
    });

    it('a declared width is the base size; the box takes the used width', () => {
      const items = (width: number) => {
        const root = doLayout(block('div', [block('div', [
          block('div', [textNode('A')], { width, flexGrow: 1 }),
          block('div', [textNode('B')], { width, flexGrow: 1 }),
        ], { display: 'flex', flexDirection: 'row', gap: 20 })]), 200);
        return ((root.children[0] as LayoutBox).children as LayoutBox[]).map(({ x, width }) => ({ x, width }));
      };
      // Grows 50 → 90, shrinks 150 → 90: the box spans exactly its advance.
      expect(items(50)).toEqual([{ x: 0, width: 90 }, { x: 110, width: 90 }]);
      expect(items(150)).toEqual([{ x: 0, width: 90 }, { x: 110, width: 90 }]);
    });

    it('gap comes off the space the items share', () => {
      expect(flexRow([
        block('div', [textNode('A')], { flexGrow: 1, flexBasis: 0 }),
        block('div', [textNode('B')], { flexGrow: 1, flexBasis: 0 }),
      ], { gap: 20 })).toEqual([90, 90]);
    });

    it('a column puts gap between its items, not after the last', () => {
      // Chrome: two 16px items with gap:20px make a 52px column.
      const height = (style: string, items: string) => layout({
        html: `<div style="display:flex;flex-direction:column;${style}">${items}</div>`, width: 200, ctx: mockCtx(),
      }).height;
      expect(height('gap:20px', '<div>a</div><div>b</div>')).toBe(height('', '<div>a</div><div>b</div>') + 20);
      expect(height('gap:20px', '<div>a</div>')).toBe(height('', '<div>a</div>'));
    });

    it('a column item sizes to its bare text', () => {
      const { layoutRoot } = layout({
        html: '<div style="display:flex"><section style="display:flex;flex-direction:column">longlongtext<p style="margin:0">x</p></section></div>',
        width: 400, ctx: mockCtx(),
      });
      const section = (layoutRoot.children[0] as LayoutBox).children[0] as LayoutBox;
      expect(section.width).toBe(120);
    });
  });

  // ─── Block strut ───────────────────────────────────────────────────

  describe('Block strut (line box minimum = block font)', () => {
    // CSS plants a "strut" in every block: an invisible zero-width inline box
    // carrying the block's OWN font + line-height at the start of each line
    // box. So a line whose only content is a SMALLER inline font is still at
    // least the block's own line-height tall. render-tag used to size the
    // line box from the inline content alone, under-measuring lists like
    // <li style="font-size:76px"><span style="font-size:42px">x</span></li>
    // (the line came out 50px instead of the block's 91px), which shrank the
    // reported element height and let edit-mode DOM spill past the box.
    it('sizes a line box to the block strut when inline content is smaller', () => {
      const ctx = mockCtx();
      const tree = block('div', [
        block(
          'li',
          [
            inline('span', [textNode('x', { fontSize: 42, lineHeight: 50 })], {
              fontSize: 42,
              lineHeight: 50,
            }),
          ],
          { display: 'list-item', fontSize: 76, lineHeight: 91 },
        ),
      ]);
      const { height } = buildLayoutTree(ctx, tree, 600);
      expect(height).toBeCloseTo(91, 0); // strut, not the span's 50
    });

    it('keeps taller inline content that exceeds the block strut', () => {
      const ctx = mockCtx();
      const tree = block('div', [
        block(
          'p',
          [
            inline('span', [textNode('x', { fontSize: 76, lineHeight: 91 })], {
              fontSize: 76,
              lineHeight: 91,
            }),
          ],
          { fontSize: 42, lineHeight: 50 },
        ),
      ]);
      const { height } = buildLayoutTree(ctx, tree, 600);
      expect(height).toBeCloseTo(91, 0); // content wins over the 50px strut
    });
  });

  // ─── List markers ──────────────────────────────────────────────────

  describe('List markers', () => {
    it('places marker to the left for LTR lists', () => {
      const li: StyledNode = {
        element: null,
        tagName: 'li',
        style: defaultStyle({ display: 'list-item', paddingLeft: 30 }),
        children: [textNode('Item')],
        textContent: null,
        listMarker: '•',
      };
      const tree = block('div', [
        block('ul', [li]),
      ]);
      const root = doLayout(tree, 200);
      const texts = collectTexts(root);
      const marker = texts.find(t => t.text === '•');
      const item = texts.find(t => t.text === 'Item');
      expect(marker).toBeDefined();
      expect(item).toBeDefined();
      // Marker should be to the left of content
      expect(marker!.x).toBeLessThan(item!.x);
    });

    it('places marker to the right for RTL lists', () => {
      const li: StyledNode = {
        element: null,
        tagName: 'li',
        style: defaultStyle({ display: 'list-item', paddingRight: 30, direction: 'rtl' }),
        children: [textNode('عنصر', { direction: 'rtl' })],
        textContent: null,
        listMarker: '•',
      };
      const tree = block('div', [
        block('ul', [li], { direction: 'rtl' }),
      ], { direction: 'rtl' });
      const root = doLayout(tree, 200);
      const texts = collectTexts(root);
      const marker = texts.find(t => t.text === '•');
      const item = texts.find(t => t.text === 'عنصر');
      expect(marker).toBeDefined();
      expect(item).toBeDefined();
      // Marker should be to the right of content
      expect(marker!.x).toBeGreaterThan(item!.x);
    });

    // ─── Chrome-matching marker positions ──────────────────────────────
    // Bullet glyphs (•/○/■) mimic Chrome's PAINTED symbols. Chrome draws a
    // synthetic disc ~ascent/3 in diameter (bigger than the font's small '•'
    // glyph), so render-tag SCALES the glyph up to that diameter. Invariants
    // held across the scale: ink right edge at contentStart - (7 + ascent/3),
    // ink center ascent/3 above the line baseline.
    // Mock metrics: ascent = 12 → gap = 7 + 4 = 11; glyph ink height =
    // aAscent(12)+aDescent(4)=16, target = ascent/3 = 4 → scale = 0.25.
    // Text markers ("1."): gap = one space advance (Chrome suffix ". ").

    it('bullet: glyph scaled so its ink diameter == ascent/3 (Chrome disc)', () => {
      const li: StyledNode = {
        element: null,
        tagName: 'li',
        style: defaultStyle({ display: 'list-item', paddingLeft: 30, fontSize: 16 }),
        children: [textNode('Item')],
        textContent: null,
        listMarker: '•',
      };
      const tree = block('div', [block('ul', [li])]);
      const root = doLayout(tree, 200);
      const marker = collectTexts(root).find(t => t.text === '•')!;
      // scale = (ascent/3) / inkHeight = 4/16 = 0.25 → drawn at 16*0.25 = 4px.
      expect(marker.style.fontSize).toBeCloseTo(4, 5);
    });

    it('bullet: ink RIGHT edge ends 7px + ascent/3 before content', () => {
      const li: StyledNode = {
        element: null,
        tagName: 'li',
        style: defaultStyle({ display: 'list-item', paddingLeft: 30, fontSize: 16 }),
        children: [textNode('Item')],
        textContent: null,
        listMarker: '•',
      };
      const tree = block('div', [block('ul', [li])]);
      const root = doLayout(tree, 200);
      const marker = collectTexts(root).find(t => t.text === '•')!;
      // Gap to the ink right edge is preserved through the scale: mock ink
      // right == advance, so ink right edge = marker.x + marker.width and must
      // land at contentStart(30) - gap(11) = 19. (origin itself = 16.5.)
      expect(marker.x + marker.width).toBeCloseTo(19, 5);
    });

    it('bullet: glyph ink center lands ascent/3 above the line baseline', () => {
      // Custom ctx: bullet ink ascent 12 / descent 0 → ink height 12, so
      // scale = (ascent/3)/12 = 1/3. The DRAWN glyph's ink center
      // (marker.y - scaledInkAscent/2) must sit ascent/3 = 4 above the line
      // baseline regardless of the scale.
      const ctx = mockCtx();
      const base = ctx.measureText.bind(ctx);
      (ctx as any).measureText = (text: string) => {
        const m = base(text);
        if (text === '•') {
          return { ...m, actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 0 };
        }
        return m;
      };
      const li: StyledNode = {
        element: null,
        tagName: 'li',
        style: defaultStyle({ display: 'list-item', paddingLeft: 30, fontSize: 16 }),
        children: [textNode('Item')],
        textContent: null,
        listMarker: '•',
      };
      const tree = block('div', [block('ul', [li])]);
      const { root } = buildLayoutTree(ctx, tree, 200);
      const texts = collectTexts(root);
      const marker = texts.find(t => t.text === '•')!;
      const item = texts.find(t => t.text === 'Item')!;
      const scale = (12 / 3) / 12; // (ascent/3) / inkHeight
      const inkCenterY = marker.y - (12 * scale) / 2;
      expect(inkCenterY).toBeCloseTo(item.y - 12 / 3, 5);
    });

    it('numbered: gap is one space advance, baseline unchanged', () => {
      const li: StyledNode = {
        element: null,
        tagName: 'li',
        style: defaultStyle({ display: 'list-item', paddingLeft: 30, fontSize: 16, listStyleType: 'decimal' }),
        children: [textNode('Item')],
        textContent: null,
        listMarker: '1.',
      };
      const tree = block('div', [block('ul', [li])]);
      const root = doLayout(tree, 200);
      const texts = collectTexts(root);
      const marker = texts.find(t => t.text === '1.')!;
      const item = texts.find(t => t.text === 'Item')!;
      // space advance = 10, marker advance = 20 → x = 30 - 10 - 20 = 0
      expect(marker.x).toBeCloseTo(0, 5);
      expect(marker.y).toBeCloseTo(item.y, 5);
    });

    it('LTR: markerStyle.paddingRight widens the gap', () => {
      const li: StyledNode = {
        element: null,
        tagName: 'li',
        style: defaultStyle({ display: 'list-item', paddingLeft: 30, fontSize: 16 }),
        children: [textNode('Item')],
        textContent: null,
        listMarker: '•',
        markerStyle: { paddingRight: 20 },
      };
      const tree = block('div', [block('ul', [li])]);
      const root = doLayout(tree, 200);
      const marker = collectTexts(root).find(t => t.text === '•')!;
      // Explicit gap 20 to the ink right edge: marker.x + marker.width = 30 - 20 = 10
      expect(marker.x + marker.width).toBeCloseTo(10, 5);
    });

    it('LTR: markerStyle.paddingRight = 0 zeroes the gap (set vs absent)', () => {
      const li: StyledNode = {
        element: null,
        tagName: 'li',
        style: defaultStyle({ display: 'list-item', paddingLeft: 30, fontSize: 16 }),
        children: [textNode('Item')],
        textContent: null,
        listMarker: '•',
        markerStyle: { paddingRight: 0 },
      };
      const tree = block('div', [block('ul', [li])]);
      const root = doLayout(tree, 200);
      const marker = collectTexts(root).find(t => t.text === '•')!;
      // gap 0: ink right edge flush against content → marker.x + marker.width = 30
      expect(marker.x + marker.width).toBeCloseTo(30, 5);
    });

    it('RTL: markerStyle.paddingLeft widens the RTL gap', () => {
      const li: StyledNode = {
        element: null,
        tagName: 'li',
        style: defaultStyle({ display: 'list-item', paddingRight: 30, fontSize: 16, direction: 'rtl' }),
        children: [textNode('عنصر', { direction: 'rtl' })],
        textContent: null,
        listMarker: '•',
        markerStyle: { paddingLeft: 20 },
      };
      const tree = block('div', [
        block('ul', [li], { direction: 'rtl' }),
      ], { direction: 'rtl' });
      const root = doLayout(tree, 200);
      const marker = collectTexts(root).find(t => t.text === '•')!;
      // RTL: marker placed to the right of li (boxRightEdge + gap).
      // Default gap = 16 * 0.15 = 2.4 → marker.x = li.x + li.width + 2.4
      // With paddingLeft=20 → gap = 20 → marker.x = li.x + li.width + 20
      // Since width depends on layout, just verify the override-vs-default delta:
      const liBox = (root.children[0] as LayoutBox).children[0] as LayoutBox;
      const expectedX = liBox.x + liBox.width + 20;
      expect(marker.x).toBeCloseTo(expectedX, 5);
    });

    it('RTL bullet: scaled ink LEFT edge sits at boxRightEdge + gap', () => {
      // Custom '•' with a non-zero left bearing so scaling of inkLeft actually
      // matters (the default mock reports actualBoundingBoxLeft = 0). scale =
      // (ascent/3)/inkH = 4/(12+4) = 0.25; default gap = 7 + 4 = 11.
      const ctx = mockCtx();
      const base = ctx.measureText.bind(ctx);
      (ctx as any).measureText = (text: string) => {
        const m = base(text);
        if (text === '•') {
          return { ...m, actualBoundingBoxLeft: 4, actualBoundingBoxRight: 6, actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 4 };
        }
        return m;
      };
      const li: StyledNode = {
        element: null,
        tagName: 'li',
        style: defaultStyle({ display: 'list-item', paddingRight: 30, fontSize: 16, direction: 'rtl' }),
        children: [textNode('عنصر', { direction: 'rtl' })],
        textContent: null,
        listMarker: '•',
      };
      const tree = block('div', [block('ul', [li], { direction: 'rtl' })], { direction: 'rtl' });
      const { root } = buildLayoutTree(ctx, tree, 200);
      const marker = collectTexts(root).find(t => t.text === '•')!;
      const liBox = (root.children[0] as LayoutBox).children[0] as LayoutBox;
      // ink left edge (facing the text) = origin - scaled left bearing (4*0.25=1)
      // must land at boxRightEdge + gap, invariant to the scale.
      expect(marker.x - 4 * 0.25).toBeCloseTo(liBox.x + liBox.width + 11, 5);
    });

    it('circle and square symbols scale to the Chrome disc like disc', () => {
      // isBullet covers disc/circle/square (BULLET_MARKERS); all three are the
      // font glyph scaled so ink height == ascent/3 (mock scale 4/16 = 0.25).
      for (const [type, glyph] of [['circle', '○'], ['square', '■']] as const) {
        const li: StyledNode = {
          element: null,
          tagName: 'li',
          style: defaultStyle({ display: 'list-item', paddingLeft: 30, fontSize: 16, listStyleType: type }),
          children: [textNode('Item')],
          textContent: null,
          listMarker: glyph,
        };
        const tree = block('div', [block('ul', [li])]);
        const root = doLayout(tree, 200);
        const marker = collectTexts(root).find(t => t.text === glyph)!;
        expect(marker.style.fontSize).toBeCloseTo(4, 5);
      }
    });

    it('marker font-size override flows into pushed marker text node', () => {
      // Number markers draw at the li/marker font unscaled (only bullet symbols
      // get the Chrome-disc scale), so the ::marker font-size flows straight
      // through — a clean check that the override reaches the pushed node.
      const li: StyledNode = {
        element: null,
        tagName: 'li',
        style: defaultStyle({ display: 'list-item', paddingLeft: 30, fontSize: 16, listStyleType: 'decimal' }),
        children: [textNode('Item')],
        textContent: null,
        listMarker: '1.',
        markerStyle: { fontSize: 8 },
      };
      const tree = block('div', [block('ul', [li])]);
      const root = doLayout(tree, 200);
      const marker = collectTexts(root).find(t => t.text === '1.')!;
      expect(marker.style.fontSize).toBe(8);
    });

    it.each([
      ['a number', 'decimal', '1.', [700, 'italic']],
      ['a bullet (Chrome\'s synthetic disc)', 'disc', '•', [400, 'normal']],
    ] as const)('%s marker in a bold italic li paints as %j', (_name, listStyleType, text, expected) => {
      const li: StyledNode = {
        element: null,
        tagName: 'li',
        style: defaultStyle({ display: 'list-item', fontWeight: 700, fontStyle: 'italic', listStyleType }),
        children: [textNode('Item')],
        textContent: null,
        listMarker: text,
      };
      const marker = collectTexts(doLayout(block('div', [block('ol', [li])]), 200)).find(t => t.text === text)!;
      expect([marker.style.fontWeight, marker.style.fontStyle]).toEqual(expected);
    });

    it('measures the marker at the ::marker font, not the li font', () => {
      // `getFontMetrics` used to leave `ctx.font` on the face it measured, so
      // on a COLD cache the marker was measured on the li's face instead of
      // its own. The per-call family name is what forces that cache miss; the
      // mock is fixed-width, so scale it by the ACTIVE font here — the width
      // is then the only witness to which font was current.
      const markerWidthFor = (markerFontSize: number) => {
        const ctx = mockCtx();
        const base = ctx.measureText.bind(ctx);
        (ctx as any).measureText = (text: string) => {
          const m = base(text);
          const px = parseFloat(ctx.font) || 16;
          return { ...m, width: (m.width * px) / 16 };
        };
        const li: StyledNode = {
          element: null,
          tagName: 'li',
          style: defaultStyle({
            display: 'list-item', paddingLeft: 30, fontSize: 16,
            fontFamily: `LiProbe${markerFontSize}`, listStyleType: 'decimal',
          }),
          // EMPTY: an li with text lays that text out first, which warms the
          // metrics cache for the li font and hides the clobber entirely.
          children: [],
          textContent: null,
          listMarker: '1.',
          markerStyle: { fontSize: markerFontSize },
        };
        const { root } = buildLayoutTree(ctx, block('div', [block('ul', [li])]), 200);
        return collectTexts(root).find(t => t.text === '1.')!.width;
      };
      // 40px is 2.5x the li's 16px. Measured on the li's face both overrides
      // come out identical, which is what the ratio catches.
      expect(markerWidthFor(40) / markerWidthFor(16)).toBeCloseTo(2.5, 5);
    });

    it.each([
      ['a table cell', '<table><tr><td><ul><li>one</li></ul></td></tr></table>'],
      ['a flex item beside bare text', '<div style="display:flex">text<div><ul><li>one</li></ul></div></div>'],
    ])('marks a list inside %s', (_, html) => {
      const { layoutRoot } = layout({ html, width: 400, ctx: mockCtx() });
      expect(collectTexts(layoutRoot).map((t) => t.text)).toContain('•');
    });
  });

  // ─── ::marker padding-inline-end (resolved from the author sheet) ──────
  // An explicit padding replaces the default bullet gap of 7 + ascent/3 =
  // 11px (mock ascent 12), so 1em at 16px widens the gap by 16 - 11 = 5.
  describe('::marker pseudo-element', () => {
    const CSS = 'body { font-family: sans-serif; font-size: 16px; }';

    /** Each `<li>`'s marker (its first child) and the non-marker text runs. */
    function markerLayout(html: string, css: string) {
      const { layoutRoot } = layout({ html: `<style>${css}</style>${html}`, width: 400, height: 400, ctx: mockCtx() });
      const markers: LayoutText[] = [];
      const items: LayoutText[] = [];
      const walk = (n: LayoutBox | LayoutText, isMarker = false) => {
        if (n.type === 'text') {
          if (isMarker) markers.push(n);
          else if (n.text.trim()) items.push(n);
          return;
        }
        n.children.forEach((c, i) => walk(c, n.tagName === 'li' && i === 0));
      };
      walk(layoutRoot);
      return { markers, items };
    }
    const ltrGap = (marker: LayoutText, item: LayoutText) => item.x - (marker.x + marker.width);

    it('padding-inline-end widens the marker→content gap (LTR)', () => {
      const def = markerLayout('<ul><li>item</li></ul>', CSS);
      const wide = markerLayout('<ul><li>item</li></ul>', `${CSS} ::marker { padding-inline-end: 1em; }`);
      expect(ltrGap(wide.markers[0], wide.items[0]) - ltrGap(def.markers[0], def.items[0])).toBeCloseTo(5, 5);
    });

    it('padding-inline-end maps to the correct side in RTL', () => {
      const html = '<ul dir="rtl"><li>عنصر</li></ul>';
      const def = markerLayout(html, CSS);
      const wide = markerLayout(html, `${CSS} ::marker { padding-inline-end: 1em; }`);
      // RTL: the marker is to the RIGHT of the content.
      const rtlGap = (m: { markers: LayoutText[]; items: LayoutText[] }) =>
        m.markers[0].x - (m.items[0].x + m.items[0].width);
      expect(rtlGap(wide) - rtlGap(def)).toBeCloseTo(5, 5);
    });

    it('a ::marker rule only matches inside the selector ancestor', () => {
      const got = markerLayout(
        '<ul class="fancy"><li>fancy</li></ul><ul><li>plain</li></ul>',
        `${CSS} .fancy ::marker { padding-inline-end: 1em; }`,
      );
      const fancy = got.items.find((i) => i.text.includes('fancy'))!;
      const plain = got.items.find((i) => i.text.includes('plain'))!;
      const fancyMarker = got.markers.find((m) => Math.abs(m.y - fancy.y) < 8)!;
      const plainMarker = got.markers.find((m) => Math.abs(m.y - plain.y) < 8)!;
      expect(ltrGap(fancyMarker, fancy) - ltrGap(plainMarker, plain)).toBeCloseTo(5, 5);
    });

    it('a higher-specificity ::marker rule wins over a lower-specificity one', () => {
      const got = markerLayout(
        '<ul><li class="special">x</li></ul>',
        `${CSS} li::marker { padding-inline-end: 0.5em; } .special::marker { padding-inline-end: 2em; }`,
      );
      expect(ltrGap(got.markers[0], got.items[0])).toBeCloseTo(32, 5);
    });
  });

  // ─── RTL inline boxes and decorations ────────────────────────────────
  // Hebrew letters (א ב ג …), not Latin: Latin in an RTL paragraph is LTR
  // text (UAX #9 level 2) and keeps its own left-to-right order.

  describe('RTL inline boxes', () => {
    it('positions background box on correct RTL word', () => {
      // "aaa <bg>bbb</bg> ccc" in RTL — background should be on "bbb" not "aaa"
      // RTL visual order: ccc bbb[bg] aaa (right to left)
      const tree = block('div', [
        block('p', [
          textNode('אאא ', { direction: 'rtl' }),
          inline('span', [
            textNode('בבב', { direction: 'rtl', backgroundColor: '#fef08a' }),
          ], { backgroundColor: '#fef08a', direction: 'rtl' }),
          textNode(' גגג', { direction: 'rtl' }),
        ], { direction: 'rtl' }),
      ], { direction: 'rtl' });

      const root = doLayout(tree, 200);
      const texts = collectTexts(root);
      const boxes = collectInlineBoxes(root);

      // Find the "bbb" text and the background box
      const bbbText = texts.find(t => t.text.includes('בבב'));
      expect(bbbText).toBeDefined();
      expect(boxes.length).toBeGreaterThan(0);

      const bgBox = boxes[0];
      // The background box should overlap with "bbb" text position
      // For RTL, bbb.x is the right edge, so the text spans [bbb.x - bbb.width, bbb.x]
      const bbbLeft = bbbText!.x - bbbText!.width;
      const bbbRight = bbbText!.x;
      const boxLeft = bgBox.x;
      const boxRight = bgBox.x + bgBox.width;

      // Box should overlap with bbb position (not aaa or ccc)
      expect(boxRight).toBeGreaterThan(bbbLeft);
      expect(boxLeft).toBeLessThan(bbbRight);
    });

    it('RTL inline box does not appear at LTR position', () => {
      // Background box should NOT be at the left side of the container
      // (which would happen if box scan used LTR order for RTL text)
      const tree = block('div', [
        block('p', [
          textNode('אאא ', { direction: 'rtl' }),
          inline('span', [
            textNode('בבב', { direction: 'rtl', backgroundColor: '#fef08a' }),
          ], { backgroundColor: '#fef08a', direction: 'rtl' }),
        ], { direction: 'rtl' }),
      ], { direction: 'rtl' });

      const root = doLayout(tree, 200);
      const boxes = collectInlineBoxes(root);

      // With 200px container and RTL, text is right-aligned.
      // "aaa bbb" = 70px. RTL curX = 200 - 70 = 130.
      // "bbb" background should be near the LEFT end of the text (RTL visual order).
      // It should NOT be at x=130 (which is where LTR scan would put the first word).
      if (boxes.length > 0) {
        const bgBox = boxes[0];
        // Box should be in the left half of the text region, not the right half
        // (since "bbb" comes second in RTL visual order = further left)
        expect(bgBox.x).toBeLessThan(170);
      }
    });
  });

  describe('RTL text decorations', () => {
    it('underline spans correct width for RTL text', () => {
      const tree = block('div', [
        block('p', [
          textNode('אבגד', { direction: 'rtl', textDecorationLine: 'underline' }),
        ], { direction: 'rtl' }),
      ], { direction: 'rtl' });

      const root = doLayout(tree, 200);
      const texts = collectTexts(root);
      const textNode_ = texts.find(t => t.text === 'אבגד');
      expect(textNode_).toBeDefined();
      expect(textNode_!.style.direction).toBe('rtl');
      expect(textNode_!.style.textDecorationLine).toBe('underline');
      expect(textNode_!.x).toBeGreaterThan(0);
    });

    it('does not merge underlined and non-underlined words in RTL groups', () => {
      // "normal <u>underlined</u> normal" in RTL
      // The underlined word must be a separate text node so its decoration renders.
      // If sameTextStyle ignores textDecorationLine, they'd merge and lose the underline.
      const tree = block('div', [
        block('p', [
          textNode('אאא ', { direction: 'rtl' }),
          textNode('בבב', { direction: 'rtl', textDecorationLine: 'underline' }),
          textNode(' גגג', { direction: 'rtl' }),
        ], { direction: 'rtl' }),
      ], { direction: 'rtl' });

      const root = doLayout(tree, 400);
      const texts = collectTexts(root);

      // "bbb" must be its own text node (not merged with "aaa" or "ccc")
      const underlinedTexts = texts.filter(t => t.style.textDecorationLine === 'underline');
      expect(underlinedTexts.length).toBeGreaterThan(0);
      // The underlined text should contain "bbb" but NOT "aaa" or "ccc"
      const underlinedContent = underlinedTexts.map(t => t.text).join('');
      expect(underlinedContent).toContain('בבב');
      expect(underlinedContent).not.toContain('אאא');
      expect(underlinedContent).not.toContain('גגג');
    });

    it('does not merge different background colors in RTL groups', () => {
      // "normal <bg>highlighted</bg> normal" in RTL
      const tree = block('div', [
        block('p', [
          textNode('אאא ', { direction: 'rtl' }),
          textNode('בבב', { direction: 'rtl', backgroundColor: 'yellow' }),
          textNode(' גגג', { direction: 'rtl' }),
        ], { direction: 'rtl' }),
      ], { direction: 'rtl' });

      const root = doLayout(tree, 400);
      const texts = collectTexts(root);

      // "bbb" must be its own text node (not merged with others)
      const bgTexts = texts.filter(t => t.style.backgroundColor === 'yellow');
      expect(bgTexts.length).toBeGreaterThan(0);
      const bgContent = bgTexts.map(t => t.text).join('');
      expect(bgContent).toContain('בבב');
      expect(bgContent).not.toContain('אאא');
    });
  });

  // ─── RTL text alignment ──────────────────────────────────────────────

  describe('RTL text alignment', () => {
    // RTL text nodes use x = right edge of the run. Container = 200, "abc" = 30px.
    const rtlRightEdge = (textAlign: string, extra: Partial<ResolvedStyle> = {}) => {
      const tree = block('div', [textNode('אבג', { direction: 'rtl' })],
        { direction: 'rtl', textAlign, ...extra });
      const t = collectTexts(doLayout(tree, 200)).find(t => t.text === 'אבג')!;
      return t.x;
    };

    it('default (start) aligns to the right edge', () => {
      expect(rtlRightEdge('start')).toBe(200);
    });

    it('text-align:right aligns to the right edge', () => {
      expect(rtlRightEdge('right')).toBe(200);
    });

    it('text-align:left aligns to the left edge', () => {
      // RTL + explicit left → line hugs the left; right edge = text width.
      expect(rtlRightEdge('left')).toBe(30);
    });

    it('text-align:end aligns to the left edge (end = left in RTL)', () => {
      expect(rtlRightEdge('end')).toBe(30);
    });

    it('text-align:center centers within the container', () => {
      expect(rtlRightEdge('center')).toBe(115); // (200-30)/2 + 30
    });

    it('text-indent insets the first line from the right edge', () => {
      // RTL inline-start is the right; indent moves the right edge inward by 40.
      expect(rtlRightEdge('start', { textIndent: 40 })).toBe(160);
    });

    it('justify expands spaces so non-last lines fill the width', () => {
      // "aaa bbb ccc ddd eee" wraps in a 100px box; non-last lines justify.
      const tree = block('div', [textNode('אאא בבב גגג דדד ההה', { direction: 'rtl' })],
        { direction: 'rtl', textAlign: 'justify', width: 100 });
      const texts = collectTexts(doLayout(tree, 100));
      // Group by line (y); RTL node x = right edge, left edge = x - width.
      const byY = new Map<number, LayoutText[]>();
      for (const t of texts) {
        const y = Math.round(t.y);
        if (!byY.has(y)) byY.set(y, []);
        byY.get(y)!.push(t);
      }
      const lines = [...byY.entries()].sort((a, b) => a[0] - b[0]).map(([, a]) => a);
      expect(lines.length).toBeGreaterThan(1);
      // Every non-last line must fill the box: right edge ~100 and left edge ~0.
      for (let i = 0; i < lines.length - 1; i++) {
        const rightEdge = Math.max(...lines[i].map(t => t.x));
        const leftEdge = Math.min(...lines[i].map(t => t.x - t.width));
        expect(rightEdge).toBeCloseTo(100, 1);
        expect(leftEdge).toBeCloseTo(0, 1);
      }
    });
  });

  // ─── Bidi override (bdo) ─────────────────────────────────────────────

  describe('Bidi override', () => {
    // An RTL override reaches Canvas wrapped in RLO…PDF, which Canvas applies; this is
    // Canvas's order (UAX #9 over the run text in its direction), controls dropped.
    const painted = (t: LayoutText) => {
      const own = resolveBidi(t.text, t.style.direction === 'rtl' ? 1 : 0);
      return visualOrder(lineLevels(own, 0, t.text.length)).map(i => t.text[i]).join('').replace(/[\u202A-\u202E]/g, '');
    };
    const visual = (texts: LayoutText[]) =>
      [...texts].sort((p, q) => p.y - q.y || p.x - q.x).map(painted).join('|');

    it('bdo dir=rtl reverses character order', () => {
      const tree = block('div', [
        inline('bdo', [textNode('abcdef', { direction: 'rtl', unicodeBidi: 'bidi-override' })],
          { direction: 'rtl', unicodeBidi: 'bidi-override' }),
      ]);
      const texts = collectTexts(doLayout(tree, 200));
      expect(texts.map(t => [t.text, t.style.direction])).toEqual([['\u202Eabcdef\u202C', 'rtl']]);
      expect(visual(texts)).toBe('fedcba');
    });

    it('bidi-override reverses run order and text across styled children', () => {
      // <bdo dir=rtl>ab<b>cd</b>ef</bdo> → visual "fe dc ba" (bold on "dc")
      const tree = block('div', [
        inline('bdo', [
          textNode('ab', { direction: 'rtl', unicodeBidi: 'bidi-override' }),
          textNode('cd', { direction: 'rtl', unicodeBidi: 'bidi-override', fontWeight: 700 }),
          textNode('ef', { direction: 'rtl', unicodeBidi: 'bidi-override' }),
        ], { direction: 'rtl', unicodeBidi: 'bidi-override' }),
      ]);
      const texts = collectTexts(doLayout(tree, 200));
      expect(visual(texts).replace(/\|/g, '')).toBe('fedcba');
      expect(painted(texts.find(t => t.style.fontWeight === 700)!)).toBe('dc');
    });

    // Chrome's DOM: lines break in logical order, then each line reverses; Canvas keeps a
    // grapheme whole.
    it('reverses each line after breaking', () => {
      const result = layout({ html: '<p><bdo dir="rtl">abc def ghi jkl</bdo></p>', width: 75, ctx: mockCtx() });
      expect(result.lines.map(l => l.text)).toEqual(['abc def', 'ghi jkl']);
      expect(visual(collectTexts(result.layoutRoot))).toBe('fed cba|lkj ihg');
      const mark = collectTexts(layout({ html: '<p><bdo dir="rtl">ae\u0301b</bdo></p>', width: 200, ctx: mockCtx() }).layoutRoot);
      expect(mark.map(t => t.text)).toEqual(['\u202Eae\u0301b\u202C']);
    });

    // recording-ctx kerns "ag" but not "ga". A later piece is measured after its left
    // context, like any split; the first has none, so it is exactly as wide as it paints.
    it('measures a split override as it paints, reversed', () => {
      const html = '<p style="margin:0;font:20px serif;overflow-wrap:break-word"><bdo dir="rtl">agagagagag</bdo></p>';
      for (const width of [45, 63, 81]) {
        const rec = recordingCtx(300, 400);
        const texts = collectTexts(layout({ html, width, ctx: rec.ctx }).layoutRoot);
        const first = texts.reduce((top, t) => (t.y < top.y ? t : top));
        expect(texts.length, `${width}`).toBeGreaterThan(1);
        rec.ctx.font = buildCanvasFont(first.style);
        expect(first.width, `${width} ${first.text}`).toBeCloseTo(rec.ctx.measureText(first.text).width, 6);
      }
    });

    it('bdo without rtl leaves order unchanged', () => {
      const tree = block('div', [
        inline('bdo', [textNode('abc', { unicodeBidi: 'bidi-override' })], { unicodeBidi: 'bidi-override' }),
      ]);
      const texts = collectTexts(doLayout(tree, 200));
      expect(texts.map(t => t.text).join('')).toBe('abc');
    });
  });

  // ─── Word spacing ──────────────────────────────────────────────────

  describe('Word spacing', () => {
    it('wider word spacing causes earlier wrapping', () => {
      // "aa bb cc dd" = 110px with default spacing (CHAR_WIDTH=10, space=10)
      // With wordSpacing: 20 (extra 20px per space), each space = 30px
      // "aa" = 20, " bb" = 50 (30+20), " cc" = 50 → total = 120
      // Container = 100px → "aa bb" = 70px fits, "cc" wraps
      // Without wordSpacing: "aa bb cc" = 80px fits in 100px
      const tree = block('div', [
        block('p', [textNode('aa bb cc dd', { wordSpacing: 20 })]),
      ]);
      const root = doLayout(tree, 100);
      const lines = getLines(root);
      // With extra 20px per space, wraps earlier than without
      expect(lines.length).toBeGreaterThan(1);
      expect(lines[0]).toBe('aa bb');
    });

    it('keeps word spacing in the sub-pixel overflow recheck', () => {
      const tree = block('div', [
        block('p', [textNode('aa bb cc', { wordSpacing: 20 })]),
      ]);
      const root = doLayout(tree, 119.5);
      expect(getLines(root)).toEqual(['aa bb', 'cc']);
    });

    // Every engine's DOM widens each U+0020 and U+00A0, collapsible or preserved.
    it('widens every preserved space and every no-break space', () => {
      const xs = (html: string) => Object.fromEntries(collectTexts(layout({ html, width: 400, ctx: mockCtx() }).layoutRoot)
        .filter((t) => t.text.trim()).map((t) => [t.text.trim(), t.x]));
      expect(xs('<p style="white-space:pre-wrap;word-spacing:20px">a  <b>b</b></p>')).toEqual({ a: 0, b: 70 });
      expect(xs('<p style="word-spacing:20px">a&nbsp;b <b>c</b></p>')).toEqual({ 'a b': 0, c: 80 });
    });

    it('keeps a no-break space\'s word-spacing in a word split to fit', () => {
      const html = '<p style="margin:0;word-spacing:20px;word-break:break-all">aa&nbsp;bb&nbsp;cc</p>';
      const texts = collectTexts(layout({ html, width: 55, ctx: mockCtx() }).layoutRoot);
      expect(texts.length).toBeGreaterThan(1);
      for (const t of texts) expect(t.width, t.text).toBe(10 * t.text.length + 20 * t.text.split(' ').length - 20);
    });
  });

  // ─── Letter spacing ────────────────────────────────────────────────

  describe('word-break: break-all', () => {
    // Chrome: every character boundary is an ordinary opportunity, so a word fills the
    // current line before it breaks; UAX #14 still keeps closers, infix punctuation and
    // `/` with the character before, and an opener with the character after (measured).
    const lines = (text: string, width: number) =>
      layout({ html: `<p style="margin:0;word-break:break-all">${text}</p>`, width, ctx: mockCtx() }).lines.map((l) => l.text.trim());

    it('fills the current line before breaking a word', () => {
      expect(lines('aaaa bbbbbbbbbbbbbbbb', 100)).toEqual(['aaaa bbbbb', 'bbbbbbbbbb', 'b']);
    });

    it('breaks a word that would fit a line of its own, at the line end', () => {
      expect(lines('aaaaaa bbbbbbb', 100)).toEqual(['aaaaaa bbb', 'bbbb']);
    });

    it('keeps punctuation and slashes with the character before, openers with the one after', () => {
      expect(lines('abcdefgh(ij),kl', 90)).toEqual(['abcdefgh', '(ij),kl']);
      expect(lines('abcdefg/hij', 70)).toEqual(['abcdef', 'g/hij']);
    });

    it('keeps a hyphen or figure dash with the character before', () => {
      // Chrome, Arial 20px: "cdef" / "g‐hijk", never a line starting with U+2010 or U+2012.
      expect(lines('abcdefg\u2010hijkl', 70)).toEqual(['abcdef', 'g\u2010hijkl']);
      expect(lines('abcdefg\u2012hijkl', 70)).toEqual(['abcdef', 'g\u2012hijkl']);
    });

    it('keeps an apostrophe with the letters either side', () => {
      // Chrome: "xxxxdon't" at 40px of Arial 20px wraps "do" / "n't", never "don'" / "t".
      expect(lines("xxxxdon't", 40)).toEqual(['xxxx', 'do', "n't"]);
      expect(lines('xxxxdon\u2019t', 40)).toEqual(['xxxx', 'do', 'n\u2019t']);
    });

    it('a word continued across inline elements fills the line too, with the same glue', () => {
      expect(lines('aaaa bb<b>bbbbbbbbbbbb</b>', 100)).toEqual(['aaaa bbbbb', 'bbbbbbbbb']);
      expect(lines('abcdef<b>g/hij</b>', 70)).toEqual(['abcdef', 'g/hij']);
    });

    it('keeps a grapheme cluster whole in a word continued across inline elements', () => {
      const family = '\u{1F468}‍\u{1F469}‍\u{1F467}';
      const result = lines(`<b>ab</b>c${family}def`, 40);
      expect(result.some((line) => line.includes(family))).toBe(true);
      expect(lines('<b>ab</b>c' + 'é'.repeat(6), 40).every((line) => /^[^\p{M}]/u.test(line))).toBe(true);
    });
  });

  describe('Letter spacing', () => {
    it('break-all accounts for letter-spacing when choosing break points', () => {
      // "ABCDEFGH" with char=10 + letter-spacing=5 → 15px effective per char.
      // Container 60px: cumulative "ABCD"=60 fits, "ABCDE"=75 wraps → 4 chars/line.
      // A trailing run with letter-spacing:0 is tokenized last, so ctx.letterSpacing
      // is left at 0px — exposing whether splitSegment re-sets it per word.
      // If it ignored letter-spacing it would fit 6 chars (60px) → "ABCDEF".
      const tree = block('div', [
        block('p', [
          textNode('ABCDEFGH', { letterSpacing: 5, wordBreak: 'break-all' }),
          textNode(' z', { letterSpacing: 0 }),
        ]),
      ]);
      const root = doLayout(tree, 60);
      const lines = getLines(root);
      expect(lines[0]).toBe('ABCD');
    });

    it('negative letter-spacing narrows measurement so more chars fit per line', () => {
      // char=10, letter-spacing=-2 → 8px effective per char.
      // Container 80px: with -2 spacing, "AAAAAAAAAA" (10 chars) = 80px fits.
      // If negatives were clamped to 0 (the bug), only 8 chars (80px) would fit
      // and the word would wrap earlier.
      const tree = block('div', [
        block('p', [
          textNode('AAAAAAAAAA BBBB', { letterSpacing: -2, wordBreak: 'break-all' }),
        ]),
      ]);
      const root = doLayout(tree, 80);
      const lines = getLines(root);
      expect(lines[0]).toBe('AAAAAAAAAA');
    });
  });

  // ─── Measuring state ───────────────────────────────────────────────
  //
  // Every measurement runs under its OWN style's font, kerning and
  // letter-spacing, whatever run was measured before it. Each case below puts
  // a later run with a different state AFTER the text under test, so a site
  // that sets only part of the state measures with that run's leftovers.

  // ─── Line fit on the engine's layout grid ───────────────────────────

  describe('Line fit on the layout grid', () => {
    // Blink and WebKit truncate the available width to a 1/64px LayoutUnit
    // (a 99.98px box is 99.96875 wide) and keep a line up to one unit over
    // it, inclusive (100px fits 99.99px's 99.984375).
    const linesAt = (width: number, letterSpacing = 0) => {
      const html = `<p style="margin:0;letter-spacing:${letterSpacing}px">aaaa bbbbb</p>`;
      return layout({ html, width, ctx: mockCtx() }).lines.map((line) => line.text);
    };

    it('a 100px line wraps in a 99.98px box and stays whole in a 99.99px one', () => {
      expect(linesAt(99.98)).toEqual(['aaaa', 'bbbbb']);
      expect(linesAt(99.99)).toEqual(['aaaa bbbbb']);
    });

    it('a line up to 1/64px over the box stays whole', () => {
      expect(linesAt(100, 0.001)).toEqual(['aaaa bbbbb']);
      expect(linesAt(100, 1 / 640)).toEqual(['aaaa bbbbb']);
    });

    it('a line more than 1/64px over the box wraps', () => {
      expect(linesAt(100, 0.002)).toEqual(['aaaa', 'bbbbb']);
    });
  });

  describe('Measuring state', () => {
    const textsOf = (html: string, width: number, ctx = mockCtx()) =>
      collectTexts(layout({ html, width, ctx }).layoutRoot);

    it('the knife-edge re-measure keeps the line\'s letter-spacing', () => {
      // 0.12px spacing: "aaaa bbbb" sums to 91.08px, 0.98 over a 90.1px line,
      // so the one-string re-measure decides. Under the trailing run's 0px it
      // read 90px and kept an overflowing line. The sweep is the reproducer
      // from the review: 140 overflowing lines between 60 and 260px.
      const html = '<p style="margin:0"><span style="letter-spacing:0.12px">aaaa bbbb cccc dddd eeee ffff</span>' +
        '<br><span style="letter-spacing:0">x</span></p>';
      const overflowing: string[] = [];
      for (let width = 60; width < 260; width += 0.05) {
        for (const line of layout({ html, width, ctx: mockCtx() }).lines) {
          if (line.bounds.width > width + 0.02) overflowing.push(`${width.toFixed(2)}: ${line.text}`);
        }
      }
      expect(overflowing).toEqual([]);
    });

    it('a soft-hyphen break draws its hyphen at the word\'s letter-spacing', () => {
      // 10px glyphs + 5px spacing: the visible '-' is 15px, as the fit test
      // reserved it. Splitting the 30px-spaced CJK word that wraps next left
      // the ctx at 30px, and the hyphen was measured at 40px.
      const html = '<p style="margin:0"><span style="letter-spacing:5px">aaaa</span>' +
        '<span style="letter-spacing:30px">\u00AD\u6C34\u6C34</span></p>';
      const hyphen = textsOf(html, 80).find((t) => t.text === '-');
      expect(hyphen?.width).toBe(15);
    });

    it('an RTL shaping group is measured at its letter-spacing', () => {
      const html = '<p style="margin:0;direction:rtl"><span style="letter-spacing:5px">abc</span>' +
        '<br><span style="letter-spacing:0">x</span></p>';
      expect(textsOf(html, 200).find((t) => t.text === 'abc')?.width).toBe(45);
    });

    it('a single-paint bidi line is one run at its own letter-spacing', () => {
      // One fillText for the whole line: its width is the line's own advances
      // (2 + 1 + 2 + 1 + 2 characters at 10 + 5px), not the trailing run's.
      const html = '<p style="margin:0"><span style="letter-spacing:5px">ab مر مر</span>' +
        '<br><span style="letter-spacing:0">x</span></p>';
      expect(textsOf(html, 200).find((t) => t.text === 'ab مر مر')?.width).toBe(120);
    });

    it('a list marker is measured at the marker\'s letter-spacing', () => {
      // The marker takes the li's 5px; the li's content is a 0px span, the
      // last run measured before the marker. "1." is 2 × 15px, as painted.
      const html = '<ol style="margin:0;padding-left:60px"><li style="letter-spacing:5px">' +
        '<span style="letter-spacing:0">x</span></li></ol>';
      expect(textsOf(html, 200).find((t) => t.text === '1.')?.width).toBe(30);
    });

    it('a character break is measured at the word\'s own kerning', () => {
      // recording-ctx kerns pairs, so a kerned and an unkerned prefix differ.
      // A trailing `font-kerning: normal` run must not reach the break-all
      // split of the `none` word before it.
      const word = 'AVAWAYTOVAWATYAVATARWAVY'.repeat(2);
      const alone = `<p style="margin:0;font-kerning:none;word-break:break-all">${word}</p>`;
      const followed = `<p style="margin:0;word-break:break-all"><span style="font-kerning:none">${word}</span>` +
        '<span style="font-kerning:normal"> z</span></p>';
      const kerned = `<p style="margin:0;word-break:break-all">${word}</p>`;
      const pieces = (html: string) => textsOf(html, 120, recordingCtx(120, 4000).ctx)
        .filter((t) => t.text.trim() && t.text !== 'z').map((t) => `${t.text}:${t.width}`);
      expect(pieces(kerned)).not.toEqual(pieces(alone)); // the text does kern
      expect(pieces(followed)).toEqual(pieces(alone));
    });

    it('measures under the canvas text rendering its style resolves to', () => {
      // Chrome's canvas \`auto\` skips features its DOM applies (a space between two
      // Hangul words is narrower); \`optimizeLegibility\` shapes like the DOM does.
      const words = 'AVAWAYTOVAWATYAVATARWAVY wavy toward';
      const widthOf = (css: string) => layout({ html: `<p style="margin:0;font:20px serif;${css}">${words}</p>`, width: 1000, ctx: recordingCtx(1000, 200).ctx })
        .lines[0].bounds.width;
      const under = (textRendering: string) => stateWidth({ font: '20px serif', fontKerning: 'normal', letterSpacing: '0px', wordSpacing: '0px', textRendering }, words);
      expect(under('optimizeLegibility')).not.toBeCloseTo(under('auto'), 3); // the text does depend on it
      expect(widthOf('')).toBeCloseTo(under('optimizeLegibility'), 6);
      expect(widthOf('text-rendering:optimizeSpeed')).toBeCloseTo(under('optimizeSpeed'), 6);
      expect(widthOf('text-rendering:geometricPrecision')).toBeCloseTo(under('geometricPrecision'), 6);
    });

    it('paints each run under the canvas text rendering its style resolves to', () => {
      const html = '<p style="margin:0">a <span style="text-rendering:optimizeSpeed">b</span> ' +
        '<span style="text-rendering:geometricPrecision">c</span> <span style="text-rendering:optimizeLegibility">d</span></p>';
      const rec = recordingCtx(400, 200);
      drawLayout({ layout: layout({ html, width: 400, ctx: rec.ctx }), width: 400, ctx: rec.ctx });
      const rendering = (text: string) => rec.paints.find((p) => JSON.parse(/^fillText\((".*?"),/.exec(p)?.[1] ?? '""').trim() === text)
        ?.match(/textRendering="(\w+)"/)?.[1];
      expect(['a', 'b', 'c', 'd'].map(rendering)).toEqual(['optimizeLegibility', 'optimizeSpeed', 'geometricPrecision', 'optimizeLegibility']);
    });

    it('measures and paints under its element\'s content language', () => {
      // HTML lang reaches shaping in Chrome and Firefox: Roboto 16px "fi fl Iİıi official"
      // is 94.06px, 96px under lang="tr" (no "fi" ligature). recording-ctx models it.
      const words = 'AVAWAYTOVAWATYAVATARWAVY wavy toward';
      const under = (lang: string) => stateWidth({ font: '20px serif', fontKerning: 'normal', letterSpacing: '0px',
        wordSpacing: '0px', textRendering: 'optimizeLegibility', lang }, words);
      expect(under('tr')).not.toBeCloseTo(under('inherit'), 3); // the text does depend on it
      const widthOf = (html: string) => layout({ html, width: 1000, ctx: recordingCtx(1000, 200).ctx }).lines[0].bounds.width;
      const p = `<p style="margin:0;font:20px serif">${words}</p>`;
      expect(widthOf(p.replace('<p', '<p lang="tr"'))).toBeCloseTo(under('tr'), 6);
      expect(widthOf(`<div lang="tr">${p}</div>`)).toBeCloseTo(under('tr'), 6);
      expect(widthOf(`<div lang="tr">${p.replace('<p', '<p lang="en"')}</div>`)).toBeCloseTo(under('en'), 6);
      expect(widthOf(p)).toBeCloseTo(under('inherit'), 6);

      const rec = recordingCtx(400, 200);
      const html = '<p style="margin:0">a <span lang="tr">b</span> <span lang="ko">c</span></p>';
      drawLayout({ layout: layout({ html, width: 400, ctx: rec.ctx }), width: 400, ctx: rec.ctx });
      const langOf = (text: string) => rec.paints.find((op) => JSON.parse(/^fillText\((".*?"),/.exec(op)?.[1] ?? '""').trim() === text)
        ?.match(/[;| ]lang="([^"]*)"/)?.[1];
      expect(['a', 'b', 'c'].map(langOf)).toEqual(['inherit', 'tr', 'ko']);
    });

    it('a width measured under one kerning is not reused under another', () => {
      // Same font, same letter-spacing, same text: only the kerning differs,
      // so the second paragraph's character breaks must not take the first's.
      const word = 'AVAWAYTOVAWATYAVATARWAVY'.repeat(2);
      const kerned = `<p style="margin:0;word-break:break-all">${word}</p>`;
      const unkerned = `<p style="margin:0;word-break:break-all;font-kerning:none">${word}</p>`;
      const widths = (html: string) => textsOf(html, 120, recordingCtx(120, 4000).ctx)
        .filter((t) => t.text.trim()).map((t) => `${t.text}:${t.width}`);
      const both = widths(kerned + unkerned);
      expect(both.slice(widths(kerned).length)).toEqual(widths(unkerned));
    });
  });

  // ─── Linear measurement ────────────────────────────────────────────
  //
  // A word's width is a difference of two measurements taken WITH its left
  // context, so kerning against the space before it survives. That context is
  // bounded: measuring the whole growing prefix of a run made a 2000-word
  // paragraph send 25.7M characters to measureText.

  describe('Linear measurement', () => {
    // Text that never repeats, so no width is answered from the per-call
    // cache and the counts below are the measuring itself.
    let seed = 7;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const word = () => Array.from({ length: 2 + random(9) }, () => 'abcdefghijklmnopqrstuvwxyzAVTWY'[random(31)]).join('');
    const longText = Array.from({ length: 2000 }, word).join(' ');
    const cjkText = Array.from({ length: 2000 }, () => String.fromCharCode(0x4E00 + random(20000))).join('');

    /** Characters measured per source character, and the longest one measure. */
    function measuring(text: string, width: number) {
      const rec = recordingCtx(width, 100000);
      let longest = 0;
      const ctx = new Proxy(rec.ctx, {
        get(target, key) {
          if (key === 'measureText') {
            return (s: string) => { longest = Math.max(longest, s.length); return target.measureText(s); };
          }
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? value.bind(target) : value;
        },
        set: (target, key, value) => Reflect.set(target, key, value),
      });
      layout({ html: `<p style="margin:0;font-size:16px">${text}</p>`, width, ctx });
      return { perChar: rec.counts.measuredChars / text.length, longest };
    }

    // The bounds scale with MEASURE_CONTEXT (32): a measured string is at
    // most the context plus one piece. Measuring the whole prefix was ~2000x.
    it('a long paragraph measures each character a bounded number of times', () => {
      const { perChar, longest } = measuring(longText, 600);
      expect(longest).toBeLessThan(200);
      expect(perChar).toBeLessThan(12);
    });

    it('simple-script text measures each word after the previous word only', () => {
      // Kerning across a space is pairwise, so the previous word and its space are the
      // whole context: no measured string holds more than two words and their spaces.
      const { longest } = measuring('alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu', 10000);
      expect(longest).toBeLessThanOrEqual('delta epsilon '.length);
    });

    it('RTL text keeps the wide measuring context', () => {
      // Between fallback-font words the engine sets the space in the fallback font, and a
      // neutral takes its direction from the words around it: the context runs to 32.
      const { longest } = measuring('مرحبا بكم في عالم النص العربي الجميل والطويل جدا هنا', 10000);
      expect(longest).toBeGreaterThan(32);
    });

    it('a long CJK run measures each character a bounded number of times', () => {
      // No spaces: the run is one word, measured whole once, then split.
      expect(measuring(cjkText, 400).perChar).toBeLessThan(24);
    });

    it('word widths keep the kerning a whole-run measure has', () => {
      // recording-ctx kerns character PAIRS, so summed word widths telescope:
      // each line's extent must equal its own text measured as one string,
      // however far into the paragraph it sits.
      const rec = recordingCtx(600, 100000);
      const result = layout({ html: `<p style="margin:0;font-size:16px">${longText}</p>`, width: 600, ctx: rec.ctx });
      const texts = collectTexts(result.layoutRoot);
      const probe = recordingCtx().ctx;
      probe.font = buildCanvasFont(texts[0].style);
      probe.fontKerning = 'normal';
      probe.textRendering = 'optimizeLegibility';
      const rows = new Map<number, LayoutText[]>();
      for (const t of texts) rows.set(t.y, [...(rows.get(t.y) ?? []), t]);
      let cursor = 0;
      let checked = 0;
      for (const row of rows.values()) {
        const lineText = row.map((t) => t.text).join('').trimEnd();
        const start = longText.indexOf(lineText, cursor);
        expect(start).toBeGreaterThanOrEqual(0);
        cursor = start + lineText.length;
        // From the line's first word: Chrome and Firefox shape it alone, without
        // the kerning of the space before it.
        const expected = probe.measureText(longText.slice(start, cursor)).width;
        const last = row.filter((t) => t.text.trim()).at(-1)!;
        expect(last.x + last.width - row[0].x).toBeCloseTo(expected, 6);
        checked++;
      }
      expect(checked).toBeGreaterThan(100);
    });

    it('a closing bracket keeps its opener, and the letter before it, in the measuring context', () => {
      // A bracket pair's direction comes from the strong type inside it and
      // the letter BEFORE the opener (UBA N0), and its glyphs follow. In
      // Lobster, Chrome measured ")" in "<Arabic>: $42.99 (<Arabic> … )"
      // 0.38px wider than with the context restarted at the last word, which
      // kept a line the DOM wraps. Here ")" reads 4px wider after "x (".
      const ctx = mockCtx();
      const measure = ctx.measureText.bind(ctx);
      ctx.measureText = (s: string) => {
        const m = measure(s);
        return /x \(.*\)/.test(s) ? { ...m, width: m.width + 4 } : m;
      };
      const html = '<p style="margin:0">x (aaaa bbbb cccc dddd eeee ffff gggg hhhh)</p>';
      const last = collectTexts(layout({ html, width: 1000, ctx }).layoutRoot).find((t) => t.text === 'hhhh)');
      expect(last?.width).toBe(54);
    });

    it('a line whose summed width fits is kept, whatever the one-string re-measure says', () => {
      // The words sum to 90.25px in a 90.5px line (a 0.25px padding edge keeps
      // their measuring apart); measured as one string the line reads 93.25px.
      // The re-measure only overrules a sum OVER the edge.
      const ctx = mockCtx();
      const measure = ctx.measureText.bind(ctx);
      ctx.measureText = (s: string) => {
        const m = measure(s);
        return s.includes('a b') ? { ...m, width: m.width + 3 } : m;
      };
      const html = '<p style="margin:0">aaaa <span style="padding-left:0.25px">bbbb</span></p>';
      expect(layout({ html, width: 90.5, ctx }).lines.map((l) => l.text)).toEqual(['aaaa bbbb']);
    });

    it('the one-string re-measure kerns nothing an element edge shapes apart', () => {
      // "xx A", a 0.5px edge, "V b" sum to 70.5px in a 70px line. As one string "AV" would
      // kern 3px and fit, but no engine kerns across an inline edge with width.
      const html = '<p style="margin:0">xx A<span style="padding-left:0.5px">V</span> b</p>';
      expect(layout({ html, width: 70, ctx: kerningCtx('AV') }).lines.map((l) => l.text.trim())).toEqual(['xx AV', 'b']);
    });

    it('a space in another state keeps its own width in the one-string re-measure', () => {
      // The words sum to 135px ("aaaa " 50 + "bbbb" 40 + a 5px space + "cccc"
      // 40), 0.25 over a 134.75px line, so the one-string re-measure decides.
      // "aaaa bbbb" kerns 0.5px narrower as one string, which fits. The space
      // between bbbb and cccc is set at -5px letter-spacing: measured inside
      // one string at the line's spacing it reads 10px and wrapped the line.
      const ctx = mockCtx();
      const measure = ctx.measureText.bind(ctx);
      ctx.measureText = (s: string) => {
        const m = measure(s);
        return s.includes(' b') ? { ...m, width: m.width - 0.5 } : m;
      };
      const html = '<p style="margin:0">aaaa <span>bbbb</span><span style="letter-spacing:-5px"> </span>cccc</p>';
      expect(layout({ html, width: 134.75, ctx }).lines.map((l) => l.text)).toEqual(['aaaa bbbb cccc']);
    });
  });

  describe('Ordered list numbering', () => {
    const markers = (html: string) => collectTexts(layout({ html, width: 400, ctx: mockCtx() }).layoutRoot)
      .filter((t) => /^-?\d+\.$/.test(t.text)).map((t) => t.text);

    it('numbers items in order, honouring start, reversed and value', () => {
      const li = (n: number, attrs = '') => Array.from({ length: n }, () => `<li${attrs}>x</li>`).join('');
      expect(markers(`<ol>${li(3)}</ol>`)).toEqual(['1.', '2.', '3.']);
      expect(markers(`<ol start="5">${li(3)}</ol>`)).toEqual(['5.', '6.', '7.']);
      expect(markers(`<ol reversed>${li(3)}</ol>`)).toEqual(['3.', '2.', '1.']);
      expect(markers(`<ol>${li(1)}<li value="10">x</li>${li(2)}</ol>`)).toEqual(['1.', '10.', '11.', '12.']);
      expect(markers(`<ol reversed start="4">${li(1)}<li value="9">x</li>${li(1)}</ol>`)).toEqual(['4.', '9.', '8.']);
      // Two lists number independently; a non-li child is skipped.
      expect(markers(`<ol>${li(2)}</ol><ol>${li(2)}</ol>`)).toEqual(['1.', '2.', '1.', '2.']);
      expect(markers(`<ol>${li(1)}<div>y</div>${li(1)}</ol>`)).toEqual(['1.', '2.']);
    });
  });

  // ─── Vertical align ────────────────────────────────────────────────

  describe('Vertical align', () => {
    // Baseline word + an aligned word on the same line; measure the y delta.
    // Mock font metrics are uniform, so length/percent/sub/super deltas are
    // deterministic (text-top/middle need real metrics → covered by pixel tests).
    const yDelta = (va: string) => {
      const tree = block('div', [block('p', [
        textNode('base'),
        textNode('X', { verticalAlign: va }),
      ])]);
      const texts = collectTexts(doLayout(tree, 400));
      const base = texts.find(t => t.text === 'base')!;
      const x = texts.find(t => t.text === 'X')!;
      return x.y - base.y;
    };

    it('length raises the baseline by the given px', () => {
      expect(yDelta('5px')).toBeCloseTo(-5, 5); // positive value → up (smaller y)
    });

    it('percentage raises by percent of line-height (20px)', () => {
      expect(yDelta('50%')).toBeCloseTo(-10, 5);
    });

    it("sub lowers, super raises by Chrome's rule (font size 16)", () => {
      // Measured off the DOM, 8-56px across three families: Blink shifts by
      // fontSize/3 + 1 and fontSize/5 + 1, in every engine. Not tunable
      // constants — what Chrome does, and the parity suites check them against it.
      const superShift = 16 / 3 + 1;
      const subShift = 16 / 5 + 1;
      expect(yDelta('sub')).toBeCloseTo(subShift, 5);
      expect(yDelta('super')).toBeCloseTo(-superShift, 5);
    });

    // The pixel corpus only covers sub/sup at 16px — the one size where the
    // old 0.4em/0.26em constants happened to agree with the engine rule — so
    // pin a display size too, where a drift back would be 4px off.
    it('super/sub scale with the parent font size', () => {
      const sizedDelta = (va: string, size: number) => {
        // The parent size lives on the BLOCK — `<p style="font-size:76px">` —
        // because a #text child's shift measures against the block it flows
        // in, not against its own (smaller) size.
        const tree = block('div', [block('p', [
          textNode('base', { fontSize: size, lineHeight: size * 1.2 }),
          textNode('X', { fontSize: size * 0.6, lineHeight: size * 1.2, verticalAlign: va }),
        ], { fontSize: size, lineHeight: size * 1.2 })]);
        const texts = collectTexts(doLayout(tree, 2000));
        return texts.find(t => t.text === 'X')!.y - texts.find(t => t.text === 'base')!.y;
      };
      expect(sizedDelta('super', 76)).toBeCloseTo(-(76 / 3 + 1), 5);
      expect(sizedDelta('sub', 76)).toBeCloseTo(76 / 5 + 1, 5);
    });

    it('baseline leaves the word on the baseline', () => {
      expect(yDelta('baseline')).toBeCloseTo(0, 5);
    });

    it('unsupported line-relative keywords fall back to baseline', () => {
      expect(yDelta('top')).toBeCloseTo(0, 5);
      expect(yDelta('bottom')).toBeCloseTo(0, 5);
    });

    // A span's background/border band belongs to its glyphs and travels with
    // them. Two colors keep the boxes from merging into one run; one font size
    // across both spans makes their heights comparable.
    const shiftDeltas = (va: string) => {
      const tree = block('div', [block('p', [
        inline('span', [textNode('base')], { backgroundColor: '#ffd400' }),
        inline('span', [textNode('X', { verticalAlign: va })],
          { backgroundColor: '#00d4ff', verticalAlign: va }),
      ])]);
      const root = doLayout(tree, 400);
      const [plainBox, raisedBox] = collectInlineBoxes(root);
      const texts = collectTexts(root);
      const plainText = texts.find(t => t.text === 'base')!;
      const raisedText = texts.find(t => t.text === 'X')!;
      return {
        box: raisedBox.y - plainBox.y,
        text: raisedText.y - plainText.y,
        heightDelta: raisedBox.height - plainBox.height,
      };
    };

    // text-top/text-bottom/middle are omitted: mock metrics are uniform, so
    // they shift by 0 here and the test would pass vacuously.
    it.each(['super', 'sub', '5px', '50%'])(
      'background box moves with its glyphs (vertical-align: %s)', (va) => {
        const { box, text, heightDelta } = shiftDeltas(va);
        expect(text).not.toBeCloseTo(0, 5); // guard: the glyphs really moved
        expect(box).toBeCloseTo(text, 5);
        expect(heightDelta).toBeCloseTo(0, 5);
      });
  });

  // ─── CJK breaking ─────────────────────────────────────────────────

  describe('CJK character breaking', () => {
    it('breaks CJK at character boundaries in preserved white space too', () => {
      const tree = block('div', [
        block('p', [textNode('\u4e00\u4e8c\u4e09\u56db', { whiteSpace: 'pre-wrap' })], { whiteSpace: 'pre-wrap' }),
      ]);
      expect(getLines(doLayout(tree, 25))).toEqual(['\u4e00\u4e8c', '\u4e09\u56db']);
    });

    it('breaks CJK at character boundaries', () => {
      // Each CJK char is 10px, container is 25px → 2 chars per line
      const tree = block('div', [
        block('p', [textNode('\u4e00\u4e8c\u4e09\u56db')]), // 一二三四
      ]);
      const root = doLayout(tree, 25);
      const lines = getLines(root);
      // 2 chars per line (20px), 3rd wraps
      expect(lines.length).toBeGreaterThanOrEqual(2);
      // Each line should have at most ~2 chars
      for (const line of lines) {
        expect(line.length).toBeLessThanOrEqual(3);
      }
    });
  });

  // ─── line-clamp ────────────────────────────────────────────────────

  describe('-webkit-line-clamp', () => {
    // Mock: each char is 10px wide. Default fontSize=16 / lineHeight=20.
    // For ellipsis "…" measureText returns 1 * 10 = 10px (one grapheme).

    it('no clamp leaves content untouched', () => {
      // 200px container, 3 wraps; clamp=0 (default).
      const tree = block('div', [
        block('p', [textNode('aaaaaaaaa bbbbbbbbb ccccccccc ddddddddd')]),
      ]);
      const root = doLayout(tree, 100);
      const lines = getLines(root);
      // 4 words × 9 chars = each 90px; one per line at 100px width → 4 lines.
      // No ellipsis anywhere.
      expect(lines.length).toBe(4);
      expect(lines.join('')).not.toContain('…');
    });

    it('content shorter than clamp: no ellipsis', () => {
      const tree = block('div', [
        block('p', [textNode('aaaaa bbbbb')], { lineClamp: 5 }),
      ]);
      const root = doLayout(tree, 1000);
      const lines = getLines(root);
      expect(lines.length).toBe(1);
      expect(lines[0]).not.toContain('…');
    });

    it('clamp=2: drops lines past 2, appends ellipsis on line 2', () => {
      // 4 single-word lines, each 9 chars wide on a 100px container.
      const tree = block('div', [
        block('p', [textNode('aaaaaaaaa bbbbbbbbb ccccccccc ddddddddd')], { lineClamp: 2 }),
      ]);
      const root = doLayout(tree, 100);
      const lines = getLines(root);
      expect(lines.length).toBe(2);
      // Line 2 ends with ellipsis (after trimming "bbbbbbbbb" to fit).
      expect(lines[1].endsWith('…')).toBe(true);
    });

    it('back-trims trailing words until ellipsis fits', () => {
      // 200px wide container; "aaaaa bbbbb ccccc ddddd" = three lines fitting
      // "aaaaa bbbbb" (11 chars + space = 12) twice... let's pick a concrete case.
      // Container 60px: "aaaa bbbb" = 9 chars=90px > 60, so first wraps.
      // Actually let's just verify ellipsis added and last char isn't a space.
      const tree = block('div', [
        block('p', [textNode('one two three four five six')], { lineClamp: 1 }),
      ]);
      const root = doLayout(tree, 50); // very narrow
      const lines = getLines(root);
      expect(lines.length).toBe(1);
      expect(lines[0].endsWith('…')).toBe(true);
      // Verify the ellipsis is preceded by a non-space character.
      const beforeEllipsis = lines[0].slice(0, -1);
      expect(beforeEllipsis).not.toMatch(/\s$/);
    });

    it('clamp=1 on already-fitting single line: no ellipsis', () => {
      const tree = block('div', [
        block('p', [textNode('short')], { lineClamp: 1 }),
      ]);
      const root = doLayout(tree, 1000);
      const lines = getLines(root);
      expect(lines.length).toBe(1);
      expect(lines[0]).not.toContain('…');
    });

    it('clamp keeps emitted line count == clampN even if content has 10 lines', () => {
      // 10 short words on a narrow container → 10 lines naturally.
      const tree = block('div', [
        block('p', [textNode('a b c d e f g h i j')], { lineClamp: 3 }),
      ]);
      const root = doLayout(tree, 15); // each 'a' (10px) + space barely fits
      const lines = getLines(root);
      expect(lines.length).toBe(3);
      expect(lines[2]).toContain('…');
    });

    it('preserves earlier lines verbatim — only the Nth gets ellipsized', () => {
      const tree = block('div', [
        block('p', [textNode('first second third fourth')], { lineClamp: 2 }),
      ]);
      // 100px width: "first" (50) + " " (10) + "second" (60) overflows;
      // so line 0 = "first", line 1 = "second", line 2 = "third", line 3 = "fourth".
      const root = doLayout(tree, 80);
      const lines = getLines(root);
      expect(lines.length).toBe(2);
      expect(lines[0]).toBe('first');
      expect(lines[1]).toContain('…');
      // Earlier lines are untouched.
      expect(lines[0]).not.toContain('…');
    });

    // ─── Regression: single-word that doesn't fit + ellipsis ─────────

    it('single word wider than line drops the word — ellipsis renders alone', () => {
      // Two long words. Container is narrow enough that NEITHER word fits
      // alongside the ellipsis. After clamp=1 keeps line 0 ("verylongword"),
      // back-trim must pop the word (since with ellipsis it still doesn't
      // fit) and the line ends with just '…'.
      const tree = block('div', [
        block('p', [textNode('verylongword anotherword')], { lineClamp: 1 }),
      ]);
      // 60px container, "verylongword" = 120px → forces a wrap.
      // Without the fix, the single-word line would have totalWidth=130
      // (>60); with the fix, the word is popped → '…' alone (10px).
      const root = doLayout(tree, 60);
      const lines = getLines(root);
      expect(lines.length).toBe(1);
      expect(lines[0]).toBe('…');
    });

    // ─── Regression: boxClose markers preserved across trim ──────────

    it('does not pop boxOpen/boxClose markers during back-trim', () => {
      // An inline span with horizontal padding/border emits boxOpen and
      // boxClose markers with empty text. After clamp+trim those markers
      // must still be present so the inline-box renders with its padding.
      // We can't easily inspect markers from the public layout API, but
      // we CAN verify the clamp produces visually-correct output (no crash,
      // ellipsis exists).
      const tree = block('div', [
        block(
          'p',
          [
            textNode('aaaa '),
            inline('span', [textNode('bbbb')], {
              backgroundColor: 'yellow',
              paddingLeft: 4,
              paddingRight: 4,
              display: 'inline',
            }),
            textNode(' cccc'),
          ],
          { lineClamp: 1 },
        ),
      ]);
      const root = doLayout(tree, 100);
      const lines = getLines(root);
      expect(lines.length).toBe(1);
      expect(lines[0]).toContain('…');
    });

    // ─── Clamp on a wrapper with block children (Chrome -webkit-box
    //     semantics: line boxes are counted across block descendants) ──

    describe('clamp across block children', () => {
      // 9-char words = 90px → exactly one word per line on a 100px container.

      it('truncates a single <p> child of a clamped wrapper', () => {
        const tree = block('div', [
          block('p', [textNode('aaaaaaaaa bbbbbbbbb ccccccccc ddddddddd')]),
        ], { lineClamp: 2 });
        const root = doLayout(tree, 100);
        const lines = getLines(root);
        expect(lines.length).toBe(2);
        expect(lines[1].endsWith('…')).toBe(true);
        expect(root.height).toBe(40); // 2 lines × 20px
      });

      it('line budget spans multiple <p> children', () => {
        const tree = block('div', [
          block('p', [textNode('aaaaaaaaa bbbbbbbbb')]),            // 2 lines
          block('p', [textNode('ccccccccc ddddddddd eeeeeeeee')]),  // 3 lines
        ], { lineClamp: 3 });
        const root = doLayout(tree, 100);
        const lines = getLines(root);
        expect(lines.length).toBe(3);
        expect(lines[0]).toBe('aaaaaaaaa');
        expect(lines[1]).toBe('bbbbbbbbb');
        expect(lines[2].endsWith('…')).toBe(true);
        expect(root.height).toBe(60);
      });

      it('drops all content after the clamp point', () => {
        const tree = block('div', [
          block('p', [textNode('aaaaaaaaa bbbbbbbbb ccccccccc')]),
          block('p', [textNode('hidden1')]),
          block('p', [textNode('hidden2')]),
        ], { lineClamp: 2 });
        const root = doLayout(tree, 100);
        const lines = getLines(root);
        expect(lines.length).toBe(2);
        expect(lines.join('')).not.toContain('hidden');
      });

      it('clamp larger than total lines: untouched, no ellipsis', () => {
        const tree = block('div', [
          block('p', [textNode('aaaaaaaaa bbbbbbbbb')]),
          block('p', [textNode('ccccccccc ddddddddd')]),
        ], { lineClamp: 10 });
        const root = doLayout(tree, 100);
        const lines = getLines(root);
        expect(lines.length).toBe(4);
        expect(lines.join('')).not.toContain('…');
        expect(root.height).toBe(80);
      });

      it("truncated paragraph's margin-bottom does not extend the wrapper", () => {
        const tree = block('div', [
          block('p', [textNode('aaaaaaaaa bbbbbbbbb ccccccccc')], { marginBottom: 30 }),
          block('p', [textNode('hidden')]),
        ], { lineClamp: 2 });
        const root = doLayout(tree, 100);
        expect(getLines(root).length).toBe(2);
        expect(root.height).toBe(40); // margin below the cut line is clipped
      });

      it('works through nested block wrappers', () => {
        const tree = block('div', [
          block('div', [
            block('p', [textNode('aaaaaaaaa bbbbbbbbb ccccccccc ddddddddd')]),
          ]),
        ], { lineClamp: 2 });
        const root = doLayout(tree, 100);
        const lines = getLines(root);
        expect(lines.length).toBe(2);
        expect(lines[1].endsWith('…')).toBe(true);
      });

      it('exact-fit boundary: following paragraph is dropped behind an ellipsis', () => {
        // The first paragraph spends the whole budget; the cut still hides
        // what follows, so its last line ends in "…" (Chrome).
        const tree = block('div', [
          block('p', [textNode('aaaaaaaaa bbbbbbbbb')]), // exactly 2 lines
          block('p', [textNode('hidden')]),
        ], { lineClamp: 2 });
        const root = doLayout(tree, 100);
        const lines = getLines(root);
        expect(lines).toEqual(['aaaaaaaaa', 'bbbbbbbbb…']);
        expect(root.height).toBe(40);
      });

      it.each([
        ['<p>Intro</p><p>two</p><p>three</p><p>four</p>', 'three…'],
        ['<p>Intro</p>\n<p>two</p>\n<p>three</p>\n', 'three'],
        ['Intro<br>two<br>three<br>four', 'three…'],
      ])('ends the last visible line in "…" only when the cut hides content: %j', (content, last) => {
        const html = '<div style="font-size:20px;line-height:24px;display:-webkit-box;' +
          `-webkit-box-orient:vertical;-webkit-line-clamp:3">${content}</div>`;
        const lines = layout({ html, width: 200, ctx: mockCtx() }).lines;
        expect(lines.map((line) => line.text)).toEqual(['Intro', 'two', last]);
      });

      it('exact-fit boundary: content hidden past an ancestor still gets the ellipsis', () => {
        const tree = block('div', [
          block('div', [
            block('p', [textNode('aaaaaaaaa')]),
            block('div', [block('p', [textNode('bbbbbbbbb')])]),
          ]),
          block('p', [textNode('hidden')]),
        ], { lineClamp: 2 });
        expect(getLines(doLayout(tree, 100))).toEqual(['aaaaaaaaa', 'bbbbbbbbb…']);
      });

      // Chrome counts an empty box after the cut, but not collapsible white space.
      it.each([
        ['an empty box', block('p', []), 'bbbbbbbbb…'],
        ['collapsible white space', textNode('  '), 'bbbbbbbbb'],
      ])('exact-fit boundary: %s after the cut', (_, after, last) => {
        const tree = block('div', [
          block('p', [textNode('aaaaaaaaa')]),
          block('p', [textNode('bbbbbbbbb')]),
          after,
        ], { lineClamp: 2 });
        expect(getLines(doLayout(tree, 100))).toEqual(['aaaaaaaaa', last]);
      });

      // Chrome: 72px for two 16px lines with 20px margins, trailing white space or not;
      // a cut drops the last margin (52px).
      it.each([
        ['nothing', []],
        ['collapsible white space', [textNode('  ')]],
      ])('exact fit keeps the last margin with %s after it', (_, after) => {
        const tree = block('div', [
          block('p', [textNode('aaaaaaaaa')], { marginBottom: 30 }),
          block('p', [textNode('bbbbbbbbb')], { marginBottom: 30 }),
          ...after,
        ], { lineClamp: 2 });
        expect(doLayout(tree, 100).height).toBe(100);
      });

      it('exact-fit boundary: inline lines before a hidden block get the ellipsis', () => {
        const tree = block('div', [
          textNode('aaaaaaaaa bbbbbbbbb'), // exactly 2 lines
          block('p', [textNode('hidden')]),
        ], { lineClamp: 2 });
        expect(getLines(doLayout(tree, 100))).toEqual(['aaaaaaaaa', 'bbbbbbbbb…']);
      });

      it('mixed inline + block children under a clamped wrapper', () => {
        const tree = block('div', [
          textNode('aaaaaaaaa bbbbbbbbb ccccccccc'), // 3 lines, truncated at 2
          block('p', [textNode('hidden')]),
        ], { lineClamp: 2 });
        const root = doLayout(tree, 100);
        const lines = getLines(root);
        expect(lines.length).toBe(2);
        expect(lines[1].endsWith('…')).toBe(true);
        expect(lines.join('')).not.toContain('hidden');
      });
    });
  });
});

describe('layout() input validation', () => {
  it.each([Infinity, -Infinity, NaN, 0, -5])('rejects width %s', (width) => {
    expect(() => layout({ html: '<p>x</p>', width, ctx: mockCtx() })).toThrowError(/width must be/);
  });

  it.each([Infinity, NaN, 0])('rejects pixelRatio %s', (pixelRatio) => {
    const result = layout({ html: '<p>x</p>', width: 100, ctx: mockCtx() });
    expect(() => drawLayout({ layout: result, width: 100, ctx: mockCtx(), pixelRatio }))
      .toThrowError(/pixelRatio must be/);
  });
});

describe('sameDecorationBand (run merging)', () => {
  // The layout joins adjacent runs that share a text style into one shaping
  // group, and the group carries ONE decoration entry. Two runs may only share
  // a group while the band they draw is the same, which is decided by the
  // DECORATING box — the element that declared the decoration, not the run.
  // The pixel proof lives in tests/decorating-box-geometry.test.ts; this pins
  // the rule directly, which is cheaper to run and to read.
  const entry = (declarer: Partial<ResolvedStyle>): DecorationEntry => ({
    line: 'underline',
    color: 'red',
    style: 'solid',
    declarer: defaultStyle(declarer),
  });

  it('two declarers that would draw the same band still merge', () => {
    // Keeps a shaping group whole across siblings declaring the same thing.
    expect(sameDecorationBand(entry({ fontSize: 30 }), entry({ fontSize: 30 }))).toBe(true);
  });

  it('a different declarer size splits the band', () => {
    expect(sameDecorationBand(entry({ fontSize: 30 }), entry({ fontSize: 80 }))).toBe(false);
  });

  it('a different declarer font splits the band', () => {
    // The path renderer reads the declarer's descent, which the family moves.
    expect(
      sameDecorationBand(entry({ fontFamily: 'A' }), entry({ fontFamily: 'B' })),
    ).toBe(false);
  });

  it('a vertical-aligned declarer splits the band', () => {
    // It decides which baseline the underline hangs off.
    expect(
      sameDecorationBand(entry({ verticalAlign: 'baseline' }), entry({ verticalAlign: 'super' })),
    ).toBe(false);
  });
});

// ─── Line paint snap ───────────────────────────────────────────────────
//
// Chrome PAINTS each line box at a whole CSS pixel, in every browser render-tag
// runs in: the line top rounds (half up) and the line's contents keep their
// laid-out offsets. Layout itself stays fractional. See `paintLineSnap`.
describe('Blink line paint snap', () => {
  /** Lay out `html`, draw it, and record every fillText baseline and band center. */
  function paint(html: string, width = 400) {
    const result = layout({ html, width, ctx: mockCtx() });
    const fills: { text: string; y: number }[] = [];
    const bands: number[] = [];
    const ctx = Object.assign(mockCtx(), {
      fillText: (text: string, _x: number, y: number) => { fills.push({ text, y }); },
      moveTo: (_x: number, y: number) => { bands.push(y); },
    });
    drawLayout({ layout: result, width, ctx });
    return { texts: collectTexts(result.layoutRoot).filter((t) => t.text.trim()), fills, bands };
  }

  it('paints each line at its rounded top; layout keeps the fraction', () => {
    // Mock font: ascent 12, descent 4. A 25.6px line is 25.59375 on Blink's
    // 1/64 grid, and (25.59375 - 16) / 2 floors to 4, so each baseline is 16px
    // below a line top of 0.3125, 25.90625 and 51.5.
    const { texts, fills } = paint(
      '<p style="margin:0;padding-top:0.3125px;font-size:16px;line-height:25.6px">aaa bbb ccc</p>', 35);
    expect(texts.map((t) => t.y)).toEqual([16.3125, 41.90625, 67.5]);
    // round(0.3125) + 16, round(25.90625) + 16, round(51.5) + 16 — half rounds up.
    expect(fills.filter((f) => f.text.trim()).map((f) => f.y)).toEqual([16, 42, 68]);
  });

  it('moves a shifted run with its line, not by rounding its own baseline', () => {
    const { texts, fills } = paint(
      '<p style="margin:0;padding-top:0.3px;font-size:16px;line-height:30px">a<sub>b</sub></p>');
    const shift = (text: string) =>
      fills.find((f) => f.text === text)!.y - texts.find((t) => t.text === text)!.y;
    const sub = texts.find((t) => t.text === 'b')!;
    expect(shift('a')).toBeCloseTo(-0.3, 9);
    expect(shift('b')).toBeCloseTo(-0.3, 9);
    // The fixture is only a test if rounding the run itself would differ.
    expect(Math.round(sub.y) - sub.y).not.toBeCloseTo(-0.3, 3);
  });

  it('hangs an auto underline ceil(fontSize / 20) below the painted baseline', () => {
    // Baseline floor((30 - 16) / 2) + 12 = 19 below the 0.3 top, painted at 19.
    // A 23px underline is 2px thick and starts ceil(1.15) = 2px below: rows
    // 21-22, a stroke centered at 22.
    const { fills, bands } = paint(
      '<p style="margin:0;padding-top:0.3px;font-size:23px;line-height:30px"><u style="text-decoration-skip-ink:none">abc</u></p>');
    expect(fills[0].y).toBe(19);
    expect(bands).toEqual([22]);
  });
});

// Blink keeps a line-height on its 1/64px LayoutUnit grid, rounded down — the
// pitch the DOM steps lines by (`multipliedLineHeight`).
describe('a CSS-wide keyword on line-height', () => {
  it('a later inherit replaces an earlier number, its multiplier included', () => {
    const ys = collectTexts(layout({
      html: '<div style="line-height:40px"><p style="margin:0;line-height:1.5;line-height:inherit">aaa bbb</p></div>',
      width: 35, ctx: mockCtx(),
    }).layoutRoot).filter((t) => t.text.trim()).map((t) => t.y);
    expect(ys[1] - ys[0]).toBe(40);
  });
});

// A percentage computes against the element's own font-size and inherits as
// that px value (computed-style-parity checks the resolved values). It once
// fell into the unitless branch: 120% was a 120x multiplier, 2400px a line.
describe('line-height: <percentage>', () => {
  const heightOf = (html: string) => layout({ html, width: 300, ctx: mockCtx() }).height;

  it('120% lays out one line like unitless 1.2', () => {
    expect(heightOf('<div style="font-size:20px;line-height:120%">hello</div>')).toBe(24);
    expect(heightOf('<div style="font-size:20px;line-height:1.2">hello</div>')).toBe(24);
  });

  it('a child inherits the computed 24px, not the ratio', () => {
    // The 40px span keeps the 24px line; unitless 1.2 recomputes to 48px.
    expect(heightOf('<div style="font-size:20px;line-height:120%"><span style="font-size:40px">hello</span></div>')).toBe(24);
    expect(heightOf('<div style="font-size:20px;line-height:1.2"><span style="font-size:40px">hello</span></div>')).toBe(48);
  });

  it('is an integer percentage, as Chrome reads it: 162.9% acts as 162%', () => {
    // 162% of 10px, rounded onto the 1/64px grid.
    const { lines } = layout({ html: '<p style="margin:0;font-size:10px;line-height:162.9%">a</p>', width: 100, ctx: mockCtx() });
    expect(lines[0].bounds.height).toBe(Math.round(16.2 * 64) / 64);
  });
});

describe('Blink LayoutUnit line-height', () => {
  const baselines = (style: string) =>
    collectTexts(layout({ html: `<p style="margin:0;${style}">aaa bbb ccc</p>`, width: 35, ctx: mockCtx() }).layoutRoot)
      .filter((t) => t.text.trim()).map((t) => t.y);

  it('steps 14px x 1.6 lines by 22.390625, not 22.4', () => {
    const ys = baselines('font-size:14px;line-height:1.6');
    expect(ys[1] - ys[0]).toBe(22.390625);
    expect(ys[2] - ys[1]).toBe(22.390625);
  });

  it('rounds a length to the nearest grid line: 22.4px is 22.40625', () => {
    const ys = baselines('font-size:14px;line-height:22.4px');
    expect(ys[1] - ys[0]).toBe(22.40625);
  });

  it('puts a fractional font-size on the grid before multiplying (15.31 x 1.15)', () => {
    // round(15.31 * 64) / 64 = 15.3125; x 1.15 = 17.609375 floored. Chromium's
    // DOM steps 17.609375; flooring 15.31 x 1.15 directly gives 17.59375.
    const ys = baselines('font-size:15.31px;line-height:1.15');
    expect(ys[1] - ys[0]).toBe(17.609375);
  });

  it('keeps a product one ulp under the grid on it (20 x 1.15 = 23)', () => {
    const ys = baselines('font-size:20px;line-height:1.15');
    expect(ys[1] - ys[0]).toBe(23);
  });
});

describe('the public baseline helpers', () => {
  it("lineBaselineOffset places Chrome's baseline", () => {
    // A line one 64th short of its 17px content area keeps the ascent (Verdana 13.6px x 1.25 =
    // 16.984375 over 14 + 3), where the exact half (-1/128) would floor a whole pixel higher.
    expect(lineBaselineOffset(25.6, 17, 5)).toBe(18);
    expect(lineBaselineOffset(16.984375, 14, 3)).toBe(14);
  });

  it('getFontMetrics gives the font box layout lays out on', () => {
    // A canvas reporting 11.52 / 4.48 lays out on Chrome's whole-px 12 / 4.
    const ctx = mockCtx();
    const measure = ctx.measureText.bind(ctx);
    ctx.measureText = (s: string) => ({ ...measure(s), fontBoundingBoxAscent: 11.52, fontBoundingBoxDescent: 4.48 });
    const { ascent, descent } = getFontMetrics(ctx, defaultStyle({ fontSize: 16 }));
    expect({ ascent, descent }).toEqual({ ascent: 12, descent: 4 });
    const result = layout({ html: '<p style="margin:0;font-size:16px;line-height:25.6px">a</p>', width: 100, ctx });
    expect(collectTexts(result.layoutRoot)[0].y).toBe(lineBaselineOffset(25.6, ascent, descent));
  });
});

describe('Firefox lays out as Chrome', () => {
  // One layout in every browser, Chrome's (README): Firefox's canvas ceils the font box
  // (CANVAS_CEILS_FONT_BOX), so this mock reports 0.72em / 0.28em as Firefox would (16px:
  // 12 / 5, where Chrome's rounds 11.52 / 4.48 to 12 / 4); Node's Blink branch reads it exact.
  const FIREFOX = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.6; rv:143.0) Gecko/20100101 Firefox/143.0';
  /** The size the mock is set to: its widths scale with it from the mock's 16px ones, as a real
   * canvas's do (Firefox measures widths at 2000px). */
  const sizeOf = (ctx: CanvasRenderingContext2D) => parseFloat(/([\d.]+)px/.exec(ctx.font)?.[1] ?? '16');

  function proportionalCtx(ceils: boolean) {
    const ctx = mockCtx();
    const measure = ctx.measureText.bind(ctx);
    ctx.measureText = (text: string) => {
      const size = sizeOf(ctx);
      const round = ceils ? Math.ceil : (v: number) => v;
      const width = measure(text).width * size / 16;
      return {
        ...measure(text), width, actualBoundingBoxRight: width,
        fontBoundingBoxAscent: round(size * 0.72), fontBoundingBoxDescent: round(size * 0.28),
      } as TextMetrics;
    };
    return ctx;
  }

  it('on the font box Chrome lays out on', async () => {
    // Three 3-char words at 30px each wrap one per line in a 35px box.
    const tree = () => block('div', [block('p', [textNode('aaa bbb ccc', { fontSize: 16 })], { fontSize: 16 })]);
    const geometry = (root: LayoutBox) => ({
      height: root.height,
      runs: collectTexts(root).filter((t) => t.text.trim()).map((t) => [t.text, t.x, t.y]),
    });
    const chrome = geometry(buildLayoutTree(proportionalCtx(false), tree(), 35).root);
    vi.resetModules();
    vi.stubGlobal('navigator', { userAgent: FIREFOX });
    try {
      const mod = await import('../../src/layout.ts');
      expect(geometry(mod.buildLayoutTree(proportionalCtx(true), tree(), 35).root)).toEqual(chrome);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it('a synthetic bold on the regular advances, painted where Chrome puts it', async () => {
    // Firefox's canvas widens each glyph of a synthetic bold (Lobster has one weight: +0.57px a
    // glyph at 20px); Chrome's keeps the regular advances. This mock widens 'Solo' bold by 2px a
    // glyph under Firefox; 'Duo' has a real bold face, its glyphs wider or narrower one by one.
    const canvas = (firefox: boolean) => {
      const ctx = mockCtx();
      const measure = ctx.measureText.bind(ctx);
      const spacings: string[] = [];
      ctx.measureText = (text: string) => {
        const m = measure(text);
        const bold = /\b700\b/.test(ctx.font);
        const width = (/Duo/.test(ctx.font) && bold ? m.width + 3 * (text.split('i').length - 1) - (text.split('W').length - 1)
          : firefox && bold ? m.width + 2 * [...text].length : m.width) * sizeOf(ctx) / 16;
        return { ...m, width, actualBoundingBoxRight: width } as TextMetrics;
      };
      ctx.fillText = () => { spacings.push(ctx.letterSpacing); };
      return { ctx, spacings };
    };
    const html = (family: string) => `<p style="margin:0;font-family:${family}">aaa <b>bbbbbb</b> ccc</p>`;
    const runs = (result: { layoutRoot: LayoutBox }) => collectTexts(result.layoutRoot).map((t) => [t.text, t.x, t.width]);
    const chrome = canvas(false);
    const chromeRuns = runs(layout({ html: html('Solo'), width: 400, ctx: chrome.ctx }));
    vi.resetModules();
    vi.stubGlobal('navigator', { userAgent: FIREFOX });
    try {
      const mod = await import('../../src/index.ts');
      mod.setDOMParser(new LinkedomDOMParser());
      const firefox = canvas(true);
      const result = mod.layout({ html: html('Solo'), width: 400, ctx: firefox.ctx });
      expect(runs(result)).toEqual(chromeRuns);
      mod.drawLayout({ layout: result, width: 400, ctx: firefox.ctx });
      expect(firefox.spacings).toContain('-2px');
      // A real bold face measures as itself.
      const duo = canvas(true);
      expect(runs(mod.layout({ html: html('Duo'), width: 400, ctx: duo.ctx }))).toEqual(
        runs(layout({ html: html('Duo'), width: 400, ctx: canvas(false).ctx })));
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it('on the advances Chrome measures, not rounded to 1/60px', async () => {
    // Firefox's canvas rounds each glyph advance to 1/60px at the font's size. Here a letter is
    // 0.5525em: 8.84px at 16px, 8.8333 rounded. 21 glyphs: 185.64px, past a 185.6px box;
    // rounded, 185.5px, which fits. An emoji takes its bitmap strike's advance in both
    // browsers: 1.25em under 160px, 1em from there. 'Opsz' letters narrow to 0.5em from 1000px,
    // 'Mixed' ones only in Cyrillic, as a fallback font designed per size would. Firefox widens
    // 'Synth' bold Arabic, a fallback with no bold face, as Gecko widens a synthetic bold, and it
    // snaps a fractional size, to 1/8px here.
    const canvas = (rounds: boolean) => {
      const ctx = mockCtx();
      const measure = ctx.measureText.bind(ctx);
      ctx.measureText = (text: string) => {
        const size = rounds ? Math.round(sizeOf(ctx) * 8) / 8 : sizeOf(ctx);
        const width = [...text].reduce((sum, ch) => {
          const em = /\p{Extended_Pictographic}/u.test(ch) ? (size < 160 ? 1.25 : 1)
            : size >= 1000 && (/Opsz/.test(ctx.font) || /Mixed/.test(ctx.font) && /\p{Script=Cyrillic}/u.test(ch))
              ? 0.5 : 0.5525;
          const synthetic = rounds && /^700 .*Synth/.test(ctx.font) && /\p{Script=Arabic}/u.test(ch);
          const widening = synthetic ? (size < 48 ? 0.25 + 0.75 * size / 48 : size / 48) : 0;
          const advance = size * em + (parseFloat(ctx.letterSpacing) || 0) + widening;
          return sum + (rounds ? Math.round(advance * 60) / 60 : advance);
        }, 0);
        return { ...measure(text), width, actualBoundingBoxRight: width } as TextMetrics;
      };
      return ctx;
    };
    const html = '<p style="margin:0;font:16px Solo">aaaaaaaaaa aaaaaaaaaa</p>';
    const emoji = '<p style="margin:0;font:16px Solo">a\u{1F600}b</p>';
    const opsz = '<p style="margin:0;font:16px Opsz">aaaaaaaaaa</p>';
    const mixed = '<p style="margin:0;font:16px Mixed">аааааааааа</p>';
    const synth = '<p style="margin:0;font:700 16px Synth">مممممم</p>';
    const small = '<p style="margin:0;font:2.2px Solo">aaaaaaaaaa</p>';
    const lines = (result: { lines: { text: string }[] }) => result.lines.map((line) => line.text.trim());
    const chrome = lines(layout({ html, width: 185.6, ctx: canvas(false) }));
    expect(chrome).toEqual(['aaaaaaaaaa', 'aaaaaaaaaa']);
    const chromeEmoji = layout({ html: emoji, width: 400, ctx: canvas(false) }).lines[0].bounds.width;
    const chromeOpsz = layout({ html: opsz, width: 400, ctx: canvas(false) }).lines[0].bounds.width;
    const chromeMixed = layout({ html: mixed, width: 400, ctx: canvas(false) }).lines[0].bounds.width;
    const chromeSynth = layout({ html: synth, width: 400, ctx: canvas(false) }).lines[0].bounds.width;
    const chromeSmall = layout({ html: small, width: 400, ctx: canvas(false) }).lines[0].bounds.width;
    vi.resetModules();
    vi.stubGlobal('navigator', { userAgent: FIREFOX });
    try {
      const mod = await import('../../src/index.ts');
      mod.setDOMParser(new LinkedomDOMParser());
      expect(lines(mod.layout({ html, width: 185.6, ctx: canvas(true) }))).toEqual(chrome);
      expect(mod.layout({ html: emoji, width: 400, ctx: canvas(true) }).lines[0].bounds.width).toBeCloseTo(chromeEmoji, 1);
      expect(mod.layout({ html: opsz, width: 400, ctx: canvas(true) }).lines[0].bounds.width).toBeCloseTo(chromeOpsz, 0);
      expect(mod.layout({ html: mixed, width: 400, ctx: canvas(true) }).lines[0].bounds.width).toBeCloseTo(chromeMixed, 0);
      // The Latin of 'Mixed' still scales, so it still lays out on Chrome's advances.
      expect(lines(mod.layout({ html: html.replace('Solo', 'Mixed'), width: 185.6, ctx: canvas(true) }))).toEqual(chrome);
      // Read at 2000px, the synthetic bold keeps a third of a px a glyph at 16px, not half.
      expect(mod.layout({ html: synth, width: 400, ctx: canvas(true) }).lines[0].bounds.width).toBeCloseTo(chromeSynth + 6 / 3, 0);
      // 2.2px snaps to 2.25 (Firefox's Open Sans at 2.2px: 1.1% off), a font that scales all the same.
      expect(mod.layout({ html: small, width: 400, ctx: canvas(true) }).lines[0].bounds.width).toBeCloseTo(chromeSmall, 2);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

// ─── Bidi visual order (UAX #9 L2 across runs) ─────────────────────────
//
// Canvas reorders only inside ONE fillText, so the order of a line's runs is
// layout's job. `paintedOrder` reads what Canvas would paint: each run is
// level-uniform after layout, so an RTL run's characters sit right to left
// from its right edge (x), an LTR run's left to right from x. The mock font
// is 10px per character. Hebrew letters: א=05D0 …
describe('Bidi visual order', () => {
  const HE = (s: string) =>
    s.replace(/[A-Z]/g, (c) => String.fromCharCode(0x05D0 + c.charCodeAt(0) - 65));

  /** Painted characters per line, left to right, spaces dropped. */
  function paintedOrder(root: LayoutBox): string[] {
    const lines = new Map<number, Array<{ x: number; c: string }>>();
    for (const t of collectTexts(root)) {
      const rtl = t.style.direction === 'rtl';
      // Inside one run Canvas orders the text itself (UAX #9 in the run's
      // direction) — reversed for a level-uniform RTL run, as-is for LTR.
      const own = resolveBidi(t.text, rtl ? 1 : 0);
      const chars = visualOrder(lineLevels(own, 0, t.text.length)).map((i) => t.text[i]);
      const left = rtl ? t.x - t.width : t.x;
      const line = lines.get(Math.round(t.y)) ?? [];
      chars.forEach((c, i) => {
        if (c.trim()) line.push({ x: left + i * CHAR_WIDTH, c });
      });
      lines.set(Math.round(t.y), line);
    }
    return [...lines.entries()].sort((a, b) => a[0] - b[0]).map(([, chars]) =>
      chars.sort((a, b) => a.x - b.x).map((p) => p.c).join(''));
  }
  const html = (h: string, width = 600) =>
    layout({ html: h, width, ctx: mockCtx() }).layoutRoot as LayoutBox;

  it('two RTL words in one bold span read right to left inside an LTR line', () => {
    // The "Mixed scripts with formatting" shape.
    const root = html(`<p>This <strong>${HE('ABC DEF')}</strong> with</p>`);
    expect(paintedOrder(root)).toEqual([`This${HE('FEDCBA')}with`]);
  });

  it('RTL words split across formatting elements still form one RTL run', () => {
    const root = html(`<p>x <b>${HE('ABC')}</b> <i>${HE('DEF')}</i> end</p>`);
    expect(paintedOrder(root)).toEqual([`x${HE('FEDCBA')}end`]);
  });

  it('a number inside an RTL run stays left to right and keeps its place', () => {
    const root = html(`<p>x <b>${HE('ABC')}</b> 123 ${HE('DEF')} y</p>`);
    expect(paintedOrder(root)).toEqual([`x${HE('FED')}123${HE('CBA')}y`]);
  });

  it('neutrals between RTL words take the RTL direction', () => {
    const root = html(`<p>abc <b>${HE('AB')},</b> ${HE('CD')}! xyz</p>`);
    // ", " sits between two R → R; "!" before " xyz" → the paragraph's LTR.
    expect(paintedOrder(root)).toEqual([`abc${HE('DC')},${HE('BA')}!xyz`]);
  });

  it('LTR words in an RTL paragraph keep their own order', () => {
    const root = html(`<p dir="rtl">${HE('ABC')} <code>abc def</code> ${HE('DEF')}.</p>`);
    expect(paintedOrder(root)).toEqual([`.${HE('FED')}abcdef${HE('CBA')}`]);
  });

  it('a dir="rtl" span is an isolate: the numbers around it stay put', () => {
    const root = html(`<p>x 1 <span dir="rtl">${HE('AB')} cd</span> 2</p>`);
    // Inside the RTL isolate "cd" (level 2) sits LEFT of the Hebrew word.
    expect(paintedOrder(root)).toEqual([`x1cd${HE('BA')}2`]);
  });

  it('box padding stays at the visual edges of a reordered box', () => {
    // "render()" in RTL: "()" is level 1, "render" level 2, so the content
    // reads "()render" — the padding must hug that, not sit between them.
    const root = html(`<p dir="rtl">${HE('AB')} <code style="padding:0 6px;background:#eee">render()</code> ${HE('CD')}</p>`);
    const texts = collectTexts(root);
    const parens = texts.find((t) => t.text === '()')!;
    const render = texts.find((t) => t.text === 'render')!;
    const box = collectInlineBoxes(root)[0];
    expect(parens.x).toBe(render.x); // "()" right edge = "render" left edge
    expect(box.x + 6).toBe(parens.x - parens.width);
    expect(box.x + box.width - 6).toBe(render.x + render.width);
  });

  it('an RTL run starts at the right x after LTR words', () => {
    const root = html(`<p>ab <b>${HE('CD')}</b></p>`);
    const run = collectTexts(root).find((t) => t.text.includes(HE('C')))!;
    expect(run.style.direction).toBe('rtl');
    // "ab " is 30px; the RTL run "CD" spans [30, 50], anchored at its right edge.
    expect(run.x).toBe(50);
  });
});

describe('<wbr> across text runs', () => {
  // The resolver turns <wbr> into its own '​' text node, so the break
  // opportunity sits BETWEEN runs: the word after it must not be glued to
  // the word before it as a mid-word run boundary.
  it('a zero-width-space run between two runs is a break opportunity', () => {
    const style = defaultStyle({ display: 'inline' });
    const run = (text: string): StyledNode => ({ element: null, tagName: '#text', style, children: [], textContent: text });
    const root = doLayout(block('div', [block('p', [run('hello'), run('​'), run('world')])]), 80);
    expect(getLines(root)).toEqual(['hello', 'world']);
  });

  it('also after an inline element and before one', () => {
    const tree = block('div', [block('p', [
      inline('b', [textNode('hello')]), textNode('​'), inline('i', [textNode('world')]),
    ])]);
    expect(getLines(doLayout(tree, 80))).toEqual(['hello', 'world']);
  });

  it('a trailing zero-width space in a run breaks before the next run', () => {
    const tree = block('div', [block('p', [inline('b', [textNode('hello​')]), textNode('world')])]);
    expect(getLines(doLayout(tree, 80))).toEqual(['hello', 'world']);
  });
});

describe('soft hyphen across text runs', () => {
  // Chrome, 60px of monospace: a soft hyphen at a text node's edge breaks with its '-' before a
  // word, but gives way to white space or a zero-width space opening the next node (which in
  // its own node it does not).
  it.each([
    ['aaaa&shy;bbbb', ['aaaa-', 'bbbb']],
    ['aaaa&shy;<b>bbbb</b>', ['aaaa-', 'bbbb']],
    ['aaaa<b>&shy;bbbb</b>', ['aaaa-', 'bbbb']],
    ['aaaa&shy;<!-- -->bbbb', ['aaaa-', 'bbbb']],
    ['aaaa&shy;<b>&shy;bbbb</b>', ['aaaa-', 'bbbb']],
    ['aaaa<b>&shy;</b>bbbb', ['aaaa-', 'bbbb']],
    ['aaaa&shy; bbbb', ['aaaa-', 'bbbb']],
    ['aaaa<b>&shy; bbbb</b>', ['aaaa-', 'bbbb']],
    ['aaaa&shy;<b> bbbb</b>', ['aaaa', 'bbbb']],
    ['<i>aaaa&shy;</i> bbbb', ['aaaa', 'bbbb']],
    ['aaaa&shy;<b>&#8203;bbbb</b>', ['aaaa', 'bbbb']],
  ])('%s', (html, lines) => {
    const { layoutRoot } = layout({ html: `<p style="margin:0">${html}</p>`, width: 60, ctx: mockCtx() });
    expect(getLines(layoutRoot).map((line) => line.trim())).toEqual(lines);
  });
});

describe('textWithBreakOpportunities: the soft hyphens and zero-width spaces layout drops', () => {
  // An exporter whose text another program wraps again (PowerPoint) needs the break
  // opportunities back: it writes `textWithBreakOpportunities ?? text` for every run.
  const runs = (body: string, width = 400, style = '') => collectTexts(layout({
    html: `<p style="margin:0;${style}">${body}</p>`, width, ctx: mockCtx(),
  }).layoutRoot);
  const written = (texts: LayoutText[]) => texts.map((t) => t.textWithBreakOpportunities ?? t.text).join('');

  it.each([
    ['A\u00ADB', 'A\u00ADB'],
    ['A&shy;B', 'A\u00ADB'],
    ['A\u200BB', 'A\u200BB'],
    ['A<wbr>B', 'A\u200BB'],
  ])('puts back %j on one line', (body, expected) => {
    const texts = runs(body);
    expect(texts.map((t) => t.text).join('')).toBe('AB');
    expect(written(texts)).toBe(expected);
  });

  it.each([
    ['in a word', 'aaaa&shy;bbbb&#8203;', 60, 'aaaa-bbbb\u200B'],
    ['after an inline-block', 'x<span style="display:inline-block">ib</span>&shy;tail&#8203;', 45, 'xib-tail\u200B'],
  ])('leaves a soft hyphen a line broke at to its drawn "-" (%s)', (_, body, width, expected) => {
    const texts = runs(body, width);
    expect(texts.find((t) => t.text === '-')).not.toHaveProperty('textWithBreakOpportunities');
    expect(written(texts)).toBe(expected);
  });

  it('keeps a character at a style boundary with the text before it', () => {
    const texts = runs('<b>A</b>&shy;B');
    expect(texts.map((t) => [t.text, t.style.fontWeight, t.textWithBreakOpportunities])).toEqual([
      ['A', 700, 'A\u00AD'],
      ['B', 400, undefined],
    ]);
  });

  it.each([
    ['uppercase', 'a&shy;b', 400, 'text-transform:uppercase', 'A\u00ADB'],
    ['an RTL override', '<bdo dir="rtl">ab&shy;c</bdo>', 400, '', '\u202Eab\u00ADc\u202C'],
    ['a merged RTL run', '\u05D0\u05D1&shy;\u05D2', 400, '', '\u05D0\u05D1\u00AD\u05D2'],
    ['a word broken by overflow-wrap', 'aaaaaaaa&#8203;b', 30, 'overflow-wrap:break-word', 'aaaaaaaa\u200Bb'],
    ['a word across runs broken by break-all', 'aa<b>bb</b>cc&#8203;d', 30, 'word-break:break-all', 'aabbcc\u200Bd'],
    ['a word after white space a wrap drops', 'aaaa &shy;bbbb', 60, '', 'aaaa\u00ADbbbb'],
  ])('matches the text of %s', (_, body, width, style, expected) => {
    const texts = runs(body, width, style);
    expect(written(texts)).toBe(expected);
    for (const t of texts) {
      if (t.textWithBreakOpportunities !== undefined) expect(t.textWithBreakOpportunities.replace(/[\u00AD\u200B]/g, '')).toBe(t.text);
    }
  });

  it('is absent on text with neither character', () => {
    for (const t of runs('AB <b>C</b>-D')) expect(t).not.toHaveProperty('textWithBreakOpportunities');
  });
});

describe('Box model: box-sizing, shrink-to-fit, percentages', () => {
  const ROOT = 'line-height:20px';
  /** Boxes marked `background: rgb(N, 0, 1)`, by N. */
  function marked(html: string, width = 400): Map<number, LayoutBox> {
    const { layoutRoot } = layout({ html: `<div style="${ROOT}">${html}</div>`, width, ctx: mockCtx() });
    const out = new Map<number, LayoutBox>();
    const walk = (node: LayoutBox | LayoutText) => {
      if (node.type !== 'box') return;
      const m = /^rgb\((\d+), ?0, ?1\)$/.exec(node.style.backgroundColor);
      if (m) {
        // One box per marked element: a second one is a box painted twice.
        if (out.has(Number(m[1]))) throw new Error(`marker ${m[1]} on more than one box`);
        out.set(Number(m[1]), node);
      }
      for (const child of node.children) walk(child as LayoutBox | LayoutText);
    };
    walk(layoutRoot);
    return out;
  }
  const bg = (n: number) => `background:rgb(${n},0,1);`;
  const geometry = (box: LayoutBox | undefined) => box && { x: box.x, y: box.y, width: box.width, height: box.height };

  describe('box-sizing', () => {
    it('content-box (the default) adds padding and border to an explicit width', () => {
      const boxes = marked(`<div style="${bg(1)}width:200px;padding:10px;border:2px solid">x</div>`);
      expect(boxes.get(1)!.width).toBe(224);
    });

    it('border-box keeps the width as the border box', () => {
      const boxes = marked(`<div style="${bg(1)}width:200px;padding:10px;border:2px solid;box-sizing:border-box">x</div>`);
      expect(boxes.get(1)!.width).toBe(200);
    });

    it('a border-box width under the padding and border is floored at them', () => {
      const boxes = marked(`<div style="${bg(1)}width:10px;padding:10px;border:2px solid;box-sizing:border-box">x</div>`);
      expect(boxes.get(1)!.width).toBe(24);
    });

    it('min-height follows box-sizing too', () => {
      const frame = 'padding:10px;border:2px solid';
      expect(marked(`<div style="${bg(1)}min-height:50px;${frame}">x</div>`).get(1)!.height).toBe(74);
      expect(marked(`<div style="${bg(1)}min-height:50px;${frame};box-sizing:border-box">x</div>`).get(1)!.height).toBe(50);
    });

    it('a child percentage resolves against a content-box parent\'s width', () => {
      const boxes = marked(`<div style="${bg(1)}width:200px;padding:20px"><div style="${bg(2)}width:50%">x</div></div>`);
      expect(geometry(boxes.get(1))).toMatchObject({ width: 240 });
      expect(geometry(boxes.get(2))).toMatchObject({ x: 20, width: 100 });
    });

    it('an inline-block width follows box-sizing', () => {
      const frame = 'display:inline-block;width:100px;padding:10px;border:2px solid';
      expect(marked(`<span style="${bg(1)}${frame}">x</span>`).get(1)!.width).toBe(124);
      expect(marked(`<span style="${bg(1)}${frame};box-sizing:border-box">x</span>`).get(1)!.width).toBe(100);
    });

    it('flex-basis is a content-box size too: the frame comes on top', () => {
      const boxes = marked(
        `<div style="display:flex;width:300px">` +
        `<div style="${bg(1)}flex:0 0 100px;padding:10px;border:2px solid">x</div>` +
        `<div style="${bg(2)}flex:1">y</div></div>`);
      expect(geometry(boxes.get(1))).toMatchObject({ x: 0, width: 124 });
      expect(geometry(boxes.get(2))).toMatchObject({ x: 124, width: 176 });
    });
  });

  describe('inline-block shrink-to-fit', () => {
    it('measures its content in the content\'s own styles', () => {
      // "Big bold" carries letter-spacing (the mock's only per-style width):
      // 8 x (10 + 5) + " small" 6 x 10 = 180 on ONE line.
      const boxes = marked(`<span style="${bg(1)}display:inline-block"><b style="letter-spacing:5px">Big bold</b> small</span>`);
      expect(geometry(boxes.get(1))).toMatchObject({ width: 180, height: 20 });
    });

    it('takes the widest line between forced breaks, not the whole text', () => {
      const boxes = marked(`<span style="${bg(1)}display:inline-block">first line<br>second</span>`);
      expect(geometry(boxes.get(1))).toMatchObject({ width: 100, height: 40 });
    });

    it('includes its own text-indent in its preferred width', () => {
      const boxes = marked(`<span style="${bg(1)}display:inline-block;text-indent:20px">alpha beta</span>`);
      expect(geometry(boxes.get(1))).toMatchObject({ width: 120, height: 20 });
    });

    it('sizes a nested inline-block from its own content', () => {
      const boxes = marked(
        `<span style="${bg(1)}display:inline-block">a <span style="${bg(2)}display:inline-block;letter-spacing:5px">inner</span> b</span>`);
      // inner: 5 x 15 = 75; outer: "a " 20 + 75 + " b" 20.
      expect(boxes.get(2)!.width).toBe(75);
      expect(geometry(boxes.get(1))).toMatchObject({ width: 115, height: 20 });
    });

    it('stays one atomic box however narrow the line, CJK content included', () => {
      // Shrink-to-fit takes the containing block's width (30), not what is
      // left of the line: the box moves to a line of its own, whole.
      const boxes = marked(`<div style="width:30px">a <span style="${bg(1)}display:inline-block">中文字</span> b</div>`);
      expect(geometry(boxes.get(1))).toMatchObject({ x: 0, y: 20, width: 30, height: 20 });
      // Narrower than its content, its own content wraps inside it.
      const narrow = marked(`<div style="width:20px"><span style="${bg(1)}display:inline-block">中文字</span></div>`);
      expect(geometry(narrow.get(1))).toMatchObject({ width: 20, height: 40 });
    });
  });

  describe('percentages against the used containing block', () => {
    it('inside a flex item, against the item\'s used width', () => {
      const boxes = marked(
        `<div style="display:flex;width:300px"><div style="${bg(1)}flex:1">` +
        `<div style="${bg(2)}width:50%">x</div><div style="${bg(3)}margin-left:10%">y</div></div>` +
        `<div style="flex:2">z</div></div>`);
      expect(boxes.get(1)!.width).toBe(100);
      expect(geometry(boxes.get(2))).toMatchObject({ x: 0, width: 50 });
      expect(geometry(boxes.get(3))).toMatchObject({ x: 10, width: 90 });
    });

    it('a percentage width inside a content-sized item counts as auto for its size', () => {
      const boxes = marked(
        `<div style="display:flex;width:390px"><div style="${bg(1)}flex:none">` +
        `<div style="${bg(2)}width:50%">alpha beta</div></div></div>`);
      expect(boxes.get(1)!.width).toBe(100);
      expect(boxes.get(2)!.width).toBe(50);
    });

    it('percentage padding inside an inline-block adds nothing to its size, then resolves against it', () => {
      const boxes = marked(
        `<span style="${bg(1)}display:inline-block">ab <span style="background:red;padding-left:20%">cd</span> ef</span>`);
      // Max-content "ab cd ef" = 80 with the padding at 0; the 16px padding
      // it then resolves to pushes "ef" onto a second line, as in the DOM.
      expect(geometry(boxes.get(1))).toMatchObject({ width: 80, height: 40 });
    });

    it('an inline-block percentage width inside a flex item', () => {
      const boxes = marked(
        `<div style="display:flex;width:300px"><div style="flex:1">` +
        `<span style="${bg(1)}display:inline-block;width:50%">x</span></div><div style="flex:2">y</div></div>`);
      expect(boxes.get(1)!.width).toBe(50);
    });
  });

  describe('percentages of the box\'s own width (text-indent, gap)', () => {
    const textX = (html: string, text: string, width = 400) => {
      const { layoutRoot } = layout({ html: `<div style="${ROOT}">${html}</div>`, width, ctx: mockCtx() });
      return collectTexts(layoutRoot).find((t) => t.text === text)!.x;
    };

    it('a text-indent percentage resolves against the block\'s own content width', () => {
      // 10% of 300, not of the 400px containing block.
      expect(textX(`<div style="width:300px;text-indent:10%">ab</div>`, 'ab')).toBe(30);
    });

    it('an inherited text-indent percentage resolves against the inheriting block', () => {
      expect(textX(`<div style="width:300px;text-indent:10%"><div style="width:100px">ab</div></div>`, 'ab')).toBe(10);
    });

    it('a re-resolved percentage keeps the ch/ex of the font that declared it', () => {
      // ch = half the font size, ex = a quarter: the declarer's 20px font, not the child's 40px.
      const ctx = mockCtx();
      const measure = ctx.measureText.bind(ctx);
      ctx.measureText = (text) => {
        const size = parseFloat(ctx.font);
        return { ...measure(text), width: text.length * size / 2, actualBoundingBoxAscent: size / 4 };
      };
      const { layoutRoot } = layout({
        html: '<div style="font-size:20px;width:50%;padding-left:calc(5% + 2ch);text-indent:clamp(1ex, 10% + 1ch, 8ex)">' +
          '<div style="width:50%;font-size:40px;padding-left:max(2ex, 5%)">text</div></div>',
        width: 400, ctx,
      });
      const text = collectTexts(layoutRoot)[0];
      // Parent padding 40 + child padding 20 + inherited indent (10% of 100 + 10).
      expect(text.x).toBe(80);
      expect(text.style.textIndent).toBe(20);
      expect(text.style.paddingLeft).toBe(20);
    });

    it('an inline-block inheriting a text-indent percentage sizes without it, then indents by it', () => {
      // Max-content "bb cc" = 50 with the indent cyclic (0); laid out at 50,
      // the 5px indent (10% of 50) pushes "cc" onto a second line — the DOM
      // gives 39.06x40 for the same shape in Open Sans (box-model-parity).
      const boxes = marked(`<div style="width:300px;text-indent:10%">a <span style="${bg(1)}display:inline-block">bb cc</span></div>`);
      expect(geometry(boxes.get(1))).toMatchObject({ width: 50, height: 40 });
    });

    it('a flex gap percentage resolves against the container\'s own content width', () => {
      const boxes = marked(
        `<div style="display:flex;width:300px;gap:10%">` +
        `<div style="${bg(1)}flex:none">a</div><div style="${bg(2)}flex:none">b</div></div>`);
      expect(geometry(boxes.get(2))).toMatchObject({ x: 40 });
    });
  });

  // Chrome's DOM, probed: the same positions in 12px monospace.
  describe('inline margins and padding', () => {
    /** Each text node's x by its text (an RTL node's x is its right edge). */
    const xs = (html: string, width = 400) => Object.fromEntries(collectTexts(
      layout({ html: `<div style="${ROOT}">${html}</div>`, width, ctx: mockCtx() }).layoutRoot,
    ).filter((t) => t.text.trim()).map((t) => [t.text, t.x]));

    it('padding moves the content whether or not the box paints', () => {
      expect(xs('<p>a<span style="padding:0 20px">b</span>c</p>')).toEqual({ a: 0, b: 30, c: 60 });
    });

    it('margins move the content and lie outside the box\'s background', () => {
      expect(xs('<p>a<span style="margin:0 20px">b</span>c</p>')).toEqual({ a: 0, b: 30, c: 60 });
      expect(xs('<p>a<span style="margin-left:-5px">b</span>c</p>')).toEqual({ a: 0, b: 5, c: 15 });
      expect(xs('<p>a<span style="margin-left:5%">b</span>c</p>')).toEqual({ a: 0, b: 30, c: 40 });
      const box = marked(`<p>a<span style="${bg(1)}margin:0 7px;padding:0 5px;border:3px solid">b</span>c</p>`).get(1)!;
      expect([box.x, box.width]).toEqual([17, 26]);
    });

    it('a nested box\'s margin lies on its parent\'s background', () => {
      const { layoutRoot } = layout({
        html: `<p>a<span style="${bg(1)}">x<span style="${bg(2)}margin:0 10px">b</span>y</span>c</p>`, width: 400, ctx: mockCtx(),
      });
      const bands = (n: number) => collectInlineBoxes(layoutRoot)
        .filter((b) => b.style.backgroundColor === `rgb(${n},0,1)`).map((b) => [b.x, b.x + b.width]);
      expect(bands(1)).toEqual([[10, 30], [40, 60]]);
      expect(bands(2)).toEqual([[30, 40]]);
    });

    it('margins open the box\'s first fragment and close its last', () => {
      expect(xs('<p>aaaa <span style="margin:0 30px">bbbb cccc</span> dd</p>', 150))
        .toEqual({ aaaa: 0, bbbb: 80, cccc: 0, dd: 80 });
    });

    it('margin-left stays on the left in RTL', () => {
      expect(xs('<p dir="rtl">א<span style="margin-left:20px;margin-right:5px">ב</span>ג</p>'))
        .toEqual({ 'א': 400, 'ב': 385, 'ג': 355 });
    });
  });

  describe('atomic inlines in the line text', () => {
    it('lines never carry U+FFFC: an inline-block whose content collapses adds no text', () => {
      for (const html of [
        '<p>a <span style="display:inline-block"> </span> b</p>',
        '<p>a <span style="display:inline-block">\t</span> b</p>',
        '<p>a <span style="display:inline-block">bb</span> c</p>',
      ]) {
        const { lines } = layout({ html, width: 300, ctx: mockCtx() });
        expect(lines.map((l) => l.text).join('\n'), html).not.toContain('\uFFFC');
      }
      const { lines } = layout({ html: '<p>a <span style="display:inline-block"> </span> b</p>', width: 300, ctx: mockCtx() });
      expect(lines.map((l) => l.text)).toEqual(['a  b']);
    });

    it('debug line entries show an inline-block\'s content, not U+FFFC', () => {
      const entries: { type: string; data: Record<string, unknown> }[] = [];
      layout({
        html: '<p>go <span style="display:inline-block">Active</span> now</p>',
        width: 300, ctx: mockCtx(), debug: (e) => entries.push(e),
      });
      const texts = entries
        .filter((e) => e.type === 'line-commit' || e.type === 'line-wrap')
        .map((e) => String(e.data.text ?? '') + String(e.data.lineText ?? ''));
      expect(texts.length).toBeGreaterThan(0);
      for (const text of texts) expect(text).not.toContain('\uFFFC');
      expect(texts).toContain('go Active now');
    });

    const atomic = (text: string, style = '') => `<span style="display:inline-block;${style}">${text}</span>`;

    // Emit reads every nonempty atomic's inner layout: a path that dropped it would throw.
    it.each([
      ['nested', `a ${atomic(`b ${atomic('\u4E2D\u6587\u5B57', 'width:20px')} c`)} d`],
      ['bidi', `<p dir="rtl">\u0642\u0628\u0644 ${atomic('one <b>\u05E9\u05EA\u05D9\u05D9\u05DD</b> three')} \u0628\u0639\u062F</p>`],
      ['clamp', `<div style="-webkit-line-clamp:1">a ${atomic('bb cc')} d ee ff</div>`],
      ['hidden content', `a ${atomic('<span style="display:none">hidden</span>', 'padding:3px')} b`],
      ['tabs and splits', atomic('ab\t\u65E5\u672C\u8A9E abcdefghij', 'white-space:pre-wrap;overflow-wrap:break-word;width:40px')],
    ])('a nonempty atomic lays out through %s, its text never U+FFFC', (_, html) => {
      for (const width of [45, 150]) {
        const result = layout({ html, width, ctx: mockCtx() });
        expect(result.lines.map((line) => line.text).join('\n')).not.toContain('\uFFFC');
        expect(collectTexts(result.layoutRoot).map((node) => node.text).join('')).not.toContain('\uFFFC');
      }
    });

    it.each(['10px', '10%'])('an empty atomic keeps its opening edge at padding-left %s without growing the strut', (padding) => {
      const html = `<div style="font-size:16px;line-height:16px">a${atomic('',
        `padding-left:${padding};padding-top:30px;padding-bottom:40px;line-height:100px;border-left:2px solid`)}b</div>`;
      const result = layout({ html, width: 100, ctx: mockCtx() });
      expect(collectTexts(result.layoutRoot).map(({ text, x, y }) => ({ text, x, y })))
        .toEqual([{ text: 'a', x: 0, y: 12 }, { text: 'b', x: 22, y: 12 }]);
      expect(result.height).toBe(16);
      expect(result.lines.map((line) => line.text)).toEqual(['ab']);
      expect(result.lines[0].bounds).toEqual({ x: 0, y: 0, width: 32, height: 16 });
    });

    it('a clamp after an atomic emits the atomic\'s real inner text', () => {
      const result = layout({
        html: `<div style="line-height:16px;-webkit-line-clamp:1">a ${atomic('bb')} cc dd</div>`,
        width: 70, ctx: mockCtx(),
      });
      expect(result.lines.map((line) => line.text)).toEqual(['a bb\u2026']);
      expect(collectTexts(result.layoutRoot).map((node) => node.text).join('')).toBe('a bb\u2026');
    });
  });

  it('an anonymous flex item does not copy the container\'s box', () => {
    const { layoutRoot } = layout({
      html: `<div style="${ROOT}"><div style="display:flex;padding:10px;border:2px solid red">text<section style="flex:1">s</section></div></div>`,
      width: 300, ctx: mockCtx(),
    });
    const bordered: LayoutBox[] = [];
    const walk = (node: LayoutBox | LayoutText) => {
      if (node.type !== 'box') return;
      if (node.style.borderTopWidth > 0) bordered.push(node);
      for (const child of node.children) walk(child as LayoutBox | LayoutText);
    };
    walk(layoutRoot);
    expect(bordered).toHaveLength(1);
    // The anonymous item sits at the container's content edge, 40px wide.
    const text = collectTexts(layoutRoot).find((t) => t.text === 'text')!;
    expect(text.x).toBe(12);
  });

  it('text decorations do not propagate into an inline-block', () => {
    const { layoutRoot } = layout({
      html: `<p style="text-decoration:underline">aa <span style="display:inline-block">bb</span> cc</p>`,
      width: 300, ctx: mockCtx(),
    });
    const texts = collectTexts(layoutRoot);
    const byText = (t: string) => texts.find((n) => n.text === t)!.style.textDecorations.map((d) => d.line);
    expect(byText('aa')).toEqual(['underline']);
    expect(byText('bb')).toEqual([]);
    expect(byText('cc')).toEqual(['underline']);
  });

  it('an inline-block\'s own decoration still applies to its content', () => {
    const { layoutRoot } = layout({
      html: `<p style="text-decoration:underline">aa <span style="display:inline-block;text-decoration:line-through">bb</span></p>`,
      width: 300, ctx: mockCtx(),
    });
    const bb = collectTexts(layoutRoot).find((n) => n.text === 'bb')!;
    expect(bb.style.textDecorations.map((d) => d.line)).toEqual(['line-through']);
    expect(bb.style.textDecorationLine).toBe('line-through');
  });
});
