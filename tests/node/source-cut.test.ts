import { afterAll, beforeAll, expect, it } from 'vitest';
import { DOMParser } from 'linkedom';
import { layout, setDOMParser } from '../../src/index.ts';
import type { LayoutBox, SourceCut } from '../../src/index.ts';
import { mockCtx } from '../helpers/mock-ctx.ts';
import { recordingCtx } from '../helpers/recording-ctx.ts';

beforeAll(() => setDOMParser(new DOMParser()));
afterAll(() => setDOMParser(null));

function cut(body: string, width: number) {
  const result = layout({
    html: '<div style="display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;font-size:16px">' + body + '</div>',
    width, ctx: recordingCtx().ctx, captureSourceCut: true,
  });
  return findCut(result.layoutRoot);
}

function findCut(box: LayoutBox): SourceCut | undefined {
  for (const line of box.lineBoxes ?? []) if (line.sourceCut) return line.sourceCut;
  for (const child of box.children) {
    if (child.type !== 'box') continue;
    const cut = findCut(child);
    if (cut) return cut;
  }
}

it('retains the DOM endpoints of the prefix and the word whose style supplied the ellipsis', () => {
  const result = cut('<p>kept <a href="/target"><sup>link</sup></a></p><p>hidden</p>', 83);
  expect(result?.end.node.nodeValue).toBe('kept ');
  expect(result?.end.offset).toBe(4);
  expect(result?.ellipsis?.parentElement?.closest('a')?.getAttribute('href')).toBe('/target');
});

it('identifies the source of a clamped blank line', () => {
  const result = cut('<p><br></p><p>later</p>', 120);
  expect(result?.end.node.nodeName.toLowerCase()).toBe('br');
  expect(result?.ellipsis).toBeUndefined();
});

it('keeps an atomic inline that precedes a discarded word', () => {
  const result = cut('<p><span style="display:inline-block">abc</span> <a>x</a></p><p>hidden</p>', 50);
  expect(result?.end.node.nodeName.toLowerCase()).toBe('span');
  expect(result?.end.offset).toBe(1);
});

it('reports the quotation element when its generated closing quote supplies the ellipsis', () => {
  const result = cut('<p><q>abc</q></p><p>hidden</p>', 150);
  expect(result?.end.node.nodeName.toLowerCase()).toBe('q');
  expect(result?.end.offset).toBe(1);
  expect(result?.ellipsis).toBe(result?.end.node);
});

function clamp(text: string, width: number, style = '', lines = 1, capture = true) {
  const html = `<p style="margin:0;-webkit-line-clamp:${lines};${style}">${text}</p>`;
  return findCut(layout({ html, width, ctx: mockCtx(), captureSourceCut: capture }).layoutRoot);
}

it('returns a cut only when requested and when content was hidden', () => {
  expect(clamp('fits', 40)).toBeUndefined();
  expect(clamp('fits later', 40, '', 1, false)).toBeUndefined();
});

it('keeps the source offset after collapsed whitespace and a decoded entity', () => {
  const cut = clamp('x   &amp; y<br>hidden', 60);
  expect(cut?.end.node.nodeValue?.slice(0, cut.end.offset)).toBe('x   & y');
});

it('maps a cut inside an expanded uppercase character back to the original text', () => {
  const cut = clamp('ßxy', 20, 'text-transform:uppercase;word-break:break-all');
  expect(cut?.end.node.nodeValue).toBe('ßxy');
  expect(cut?.end.offset).toBe(0);
  expect(cut?.end.suffix).toBe('S');
});

it('identifies the end of a preserved space that occupied a blank wrapped line', () => {
  const cut = clamp(' abcdefgh', 35, 'white-space:pre-wrap;overflow-wrap:break-word');
  expect(cut?.end.node.nodeValue).toBe(' abcdefgh');
  expect(cut?.end.offset).toBe(1);
  expect(cut?.ellipsis).toBeUndefined();
});

it('keeps a visible discretionary hyphen with the style of its preceding glyph', () => {
  const cut = clamp('<b>ab</b><i>&shy;longword</i>', 40);
  expect(cut?.end.suffix).toBe('-');
  expect(cut?.ellipsis?.parentElement?.localName).toBe('b');
});

it('preserves the prior line when the ellipsis displaces the whole next line', () => {
  const cut = clamp('ab cdxy later', 40, '', 2);
  expect(cut?.end.node.nodeValue?.slice(0, cut.end.offset)).toBe('ab');
  expect(cut?.ellipsisOnNewLine).toBe(true);
});

it('keeps an empty inline whose padding occupies the end of the visible paragraph', () => {
  const result = cut('<p>A<span style="padding-left:6px"></span></p><p>hidden</p>', 100);
  expect(result?.end.node.nodeName.toLowerCase()).toBe('span');
  expect(result?.end.offset).toBe(1);
});
