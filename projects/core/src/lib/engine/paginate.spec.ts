import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Yoga } from 'yoga-layout/load';
import { createNode, type PdfNode } from '../tree/node';
import { collectAnchors } from './anchors';
import type { Box, LayoutContext } from './layout';
import { pageSize, paginatePage, type PageLayout, type PlacedBox } from './paginate';
import { resolveStyles } from './style';
import { createPdfkitWriter, type PdfWriter } from './writer';

let yoga: Yoga;
let writer: PdfWriter;
beforeAll(async () => {
  const { loadYoga } = await import('yoga-layout/load');
  yoga = await loadYoga();
  writer = await createPdfkitWriter({ compress: false });
});

const A4_HEIGHT = 841.89;
const PADDING = 36;
const NUMBER_HEIGHT = 9;
const CONTENT_TOP = PADDING;
const CONTENT_BOTTOM = A4_HEIGHT - PADDING - NUMBER_HEIGHT;

function el(
  tag: string,
  style: Record<string, string> = {},
  children: PdfNode[] = [],
  props: Record<string, unknown> = {},
): PdfNode {
  const node = createNode('element', tag);
  node.rawStyle = style;
  node.owner = { pdfProps: () => props };
  for (const child of children) {
    child.parent = node;
    node.children.push(child);
  }
  return node;
}

function row(height = 20, header = false): PdfNode {
  return el('pdf-row', { height: String(height) }, [el('pdf-cell')], { header });
}

function table(bodyRows: number, withHeader = true, style: Record<string, string> = {}): PdfNode {
  const rows = Array.from({ length: bodyRows }, () => row());
  return el('pdf-table', style, withHeader ? [row(20, true), ...rows] : rows, {
    columns: ['1fr'],
  });
}

function pageNumber(style: Record<string, string> = { height: String(NUMBER_HEIGHT) }): PdfNode {
  return el('pdf-page-number', style, [], { format: '{page} / {total}' });
}

function page(
  children: PdfNode[],
  style: Record<string, string> = { padding: String(PADDING) },
  props: Record<string, unknown> = { size: 'A4', orientation: 'portrait' },
): PdfNode {
  return el('pdf-page', style, children, props);
}

function paginate(root: PdfNode, warn = vi.fn<(message: string) => void>()): PageLayout[] {
  const ctx: LayoutContext = { yoga, metrics: writer, images: new Map(), warn };
  return paginatePage(root, resolveStyles(root), ctx);
}

function bottom(placed: PlacedBox): number {
  return placed.y + placed.box.h;
}

const HEADER_WITHOUT_FIRST_ROW =
  'ngpdf: pdf-table header rows do not fit on a page with the first row and are not repeated';
const SKIPPED_HEADER =
  'ngpdf: a pdf-table header is not repeated above a row that fits a page only without it';

function isHeader(node: PdfNode): boolean {
  return node.owner?.pdfProps()['header'] === true;
}

describe('paginatePage: tables', () => {
  // 760.89pt of content below the header row's 20pt leaves room for 37 rows of 20pt.
  const ROWS_PER_PAGE = Math.floor((CONTENT_BOTTOM - CONTENT_TOP - 20) / 20);

  function checkTable(pages: PageLayout[], rows: number): void {
    expect(ROWS_PER_PAGE).toBe(37);
    expect(pages).toHaveLength(Math.ceil(rows / ROWS_PER_PAGE));
    const body: PdfNode[] = [];
    for (const [index, laid] of pages.entries()) {
      expect(laid.width).toBe(595.28);
      expect(laid.height).toBe(A4_HEIGHT);
      expect(isHeader(laid.placed[0]!.box.node)).toBe(true);
      expect(laid.placed[0]!.y).toBeCloseTo(CONTENT_TOP, 6);
      expect(laid.placed.filter((p) => isHeader(p.box.node))).toHaveLength(1);
      for (const placed of laid.placed) {
        expect(bottom(placed)).toBeLessThanOrEqual(CONTENT_BOTTOM + 1e-6);
        expect(placed.clipBottom).toBeUndefined();
        expect(placed.x).toBeCloseTo(PADDING, 6);
        if (!isHeader(placed.box.node)) body.push(placed.box.node);
      }
      const expected = Math.min(ROWS_PER_PAGE, rows - index * ROWS_PER_PAGE);
      expect(laid.placed).toHaveLength(expected + 1);
      // Rows follow each other with no gap, right below the header.
      laid.placed.forEach((placed, i) => {
        expect(placed.y).toBeCloseTo(CONTENT_TOP + 20 * i, 6);
      });
    }
    expect(new Set(body).size).toBe(rows);
  }

  it('repeats the header on every page and keeps rows above the page number', () => {
    const root = page([table(140), pageNumber()]);
    const pages = paginate(root);
    checkTable(pages, 140);
    const rows = root.children[0]!.children.slice(1);
    expect(pages.flatMap((p) => p.placed.slice(1).map((placed) => placed.box.node))).toEqual(rows);
  });

  it('paginates a table inside a column pdf-view the same way', () => {
    const plain = paginate(page([table(140), pageNumber()]));
    const wrapped = paginate(page([el('pdf-view', {}, [table(140)]), pageNumber()]));
    checkTable(wrapped, 140);
    expect(wrapped.map((p) => p.placed.map((placed) => placed.y))).toEqual(
      plain.map((p) => p.placed.map((placed) => placed.y)),
    );
  });

  it('places a header-only table once on one page', () => {
    const header = row(20, true);
    const root = page([el('pdf-table', {}, [header], { columns: ['1fr'] }), pageNumber()]);
    const pages = paginate(root);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.placed.map((p) => p.box.node)).toEqual([header]);
    expect(pages[0]!.placed[0]!.y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('draws the header when the table body contains only a note or an absolute box', () => {
    for (const child of [
      el('pdf-note'),
      el('pdf-view', { position: 'absolute', width: '10', height: '10' }),
    ]) {
      const header = row(20, true);
      const root = page([el('pdf-table', {}, [header, child], { columns: ['1fr'] })]);
      const pages = paginate(root);
      const placed = pages[0]!.placed;
      expect(
        pages.flatMap((laid) => laid.placed).filter((item) => isHeader(item.box.node)),
      ).toHaveLength(1);
      expect(placed[0]!.box.node).toBe(header);
    }
  });

  it('repeats the header for direct in-flow text outside a row', () => {
    const header = row(20, true);
    const content = el('pdf-text', { 'font-size': '20', 'white-space': 'pre-wrap' }, [
      createNode('text', '', Array.from({ length: 100 }, () => 'Table content').join('\n')),
    ]);
    const root = page([el('pdf-table', {}, [header, content], { columns: ['1fr'] })]);
    const pages = paginate(root);
    expect(pages.length).toBeGreaterThan(1);
    for (const laid of pages) {
      expect(laid.placed[0]!.box.node).toBe(header);
      expect(laid.placed.filter((placed) => isHeader(placed.box.node))).toHaveLength(1);
    }
  });

  it('moves the header with its first row when the two do not fit', () => {
    // 740pt of filler leaves 20.89pt: room for the header but not for header plus row.
    const filler = el('pdf-view', { height: '740' });
    const pages = paginate(page([filler, table(2), pageNumber()]));
    expect(pages).toHaveLength(2);
    expect(pages[0]!.placed.map((p) => p.box.node)).toEqual([filler]);
    expect(pages[1]!.placed).toHaveLength(3);
    expect(isHeader(pages[1]!.placed[0]!.box.node)).toBe(true);
  });

  it('keeps the table gap between a repeated header and the first row', () => {
    const pages = paginate(page([table(60, true, { gap: '4' }), pageNumber()]));
    expect(pages.length).toBeGreaterThan(1);
    for (const laid of pages) {
      const [header, first] = laid.placed;
      expect(first!.y - bottom(header!)).toBeCloseTo(4, 6);
    }
  });

  it('keeps the table row gap between a repeated header and the first row', () => {
    const pages = paginate(page([table(60, true, { gap: '4 30' }), pageNumber()]));
    expect(pages.length).toBeGreaterThan(1);
    for (const laid of pages) {
      const [header, first] = laid.placed;
      expect(first!.y - bottom(header!)).toBeCloseTo(4, 6);
    }
  });

  it('keeps a percentage row gap between a repeated header and the first row', () => {
    const pages = paginate(page([table(60, true, { 'row-gap': '0.1%' }), pageNumber()]));
    expect(pages.length).toBeGreaterThan(1);
    const [header, first, second] = pages[0]!.placed;
    const gap = first!.y - bottom(header!);
    expect(gap).toBeGreaterThan(0);
    // Yoga places rows in float32, so gaps differ below 1e-5.
    expect(second!.y - bottom(first!)).toBeCloseTo(gap, 5);
    for (const laid of pages.slice(1)) {
      const [repeated, next] = laid.placed;
      expect(next!.y - bottom(repeated!)).toBeCloseTo(gap, 5);
    }
  });

  it('leaves the space justify-content adds out of a percentage header gap', () => {
    const tall = el(
      'pdf-table',
      { height: '300', 'justify-content': 'space-between', 'row-gap': '10%' },
      [row(20, true), row()],
      {
        columns: ['1fr'],
      },
    );
    // A 100pt content area: header, 30pt gap and row fit together.
    const root = page(
      [tall, pageNumber()],
      { padding: String(PADDING) },
      { size: [300, 100 + 2 * PADDING + NUMBER_HEIGHT] },
    );
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(root, warn);
    expect(warn).not.toHaveBeenCalledWith(HEADER_WITHOUT_FIRST_ROW);
    const laid = pages.find((p) => p.placed.length === 2)!;
    const [header, first] = laid.placed;
    expect(isHeader(header!.box.node)).toBe(true);
    expect(first!.y - bottom(header!)).toBeCloseTo(30, 6);
  });

  it('starts the header where the table starts, after its border and padding', () => {
    const pages = paginate(
      page([table(3, true, { 'border-width': '2', padding: '3' }), pageNumber()]),
    );
    expect(pages[0]!.placed[0]!.y).toBeCloseTo(CONTENT_TOP + 5, 6);
  });

  it('places rows that come before the header after it', () => {
    const first = row();
    const header = row(20, true);
    const root = page([el('pdf-table', {}, [first, header], { columns: ['1fr'] })]);
    const placed = paginate(root)[0]!.placed;
    expect(placed.map((p) => p.box.node)).toEqual([header, first]);
    expect(placed[1]!.y).toBeCloseTo(CONTENT_TOP + 20, 6);
  });

  it('places a header taller than the content area once and paginates the rows without it', () => {
    const header = row(900, true);
    const rows = Array.from({ length: 50 }, () => row());
    const warn = vi.fn<(message: string) => void>();
    const root = page([el('pdf-table', {}, [header, ...rows], { columns: ['1fr'] }), pageNumber()]);
    const pages = paginate(root, warn);
    expect(pages[0]!.placed).toHaveLength(1);
    expect(pages[0]!.placed[0]!.box.node).toBe(header);
    expect(pages[0]!.placed[0]!.clipBottom).toBeCloseTo(CONTENT_BOTTOM, 6);
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      'ngpdf: pdf-table header rows are taller than a page and are not repeated',
      'ngpdf: pdf-row header is taller than a page and is cut at the bottom',
    ]);
    const placed = pages.slice(1).flatMap((p) => p.placed);
    expect(placed.map((p) => p.box.node)).toEqual(rows);
    expect(placed.every((p) => p.clipBottom === undefined)).toBe(true);
  });

  it('drops the header on a page whose row fits only without it', () => {
    const header = row(100, true);
    const rows = [row(20), row(700), row(20)];
    const warn = vi.fn<(message: string) => void>();
    const root = page([el('pdf-table', {}, [header, ...rows], { columns: ['1fr'] }), pageNumber()]);
    const pages = paginate(root, warn);
    expect(pages.map((p) => p.placed.map((placed) => placed.box.node))).toEqual([
      [header, rows[0]],
      [rows[1], rows[2]],
    ]);
    expect(pages[1]!.placed[0]!.y).toBeCloseTo(CONTENT_TOP, 6);
    // Once per page here; the render keeps one of each warning.
    expect(new Set(warn.mock.calls.map(([message]) => message))).toEqual(
      new Set([
        'ngpdf: a pdf-table header is not repeated above a row that fits a page only without it',
      ]),
    );
  });

  it('warns when several header rows together are too tall to repeat', () => {
    const headers = [row(400, true), row(400, true)];
    const rows = Array.from({ length: 50 }, () => row());
    const warn = vi.fn<(message: string) => void>();
    const root = page([
      el('pdf-table', {}, [...headers, ...rows], { columns: ['1fr'] }),
      pageNumber(),
    ]);
    const pages = paginate(root, warn);
    const placed = pages.flatMap((p) => p.placed.map((laid) => laid.box.node));
    expect(placed).toEqual([...headers, ...rows]);
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      'ngpdf: pdf-table header rows are taller than a page and are not repeated',
    ]);
  });

  // Repeated, the header would be left off the only row's page, so it was never drawn.
  it.each([999.5, 1000, 1000.0005, 1000.004])(
    'draws a %spt header that cannot share a page with the first row once, as a row',
    (height) => {
      const header = row(height, true);
      const body = row(10);
      const warn = vi.fn<(message: string) => void>();
      const root = page(
        [el('pdf-table', {}, [header, body], { columns: ['1fr'] })],
        {},
        { size: [200, 1000] },
      );
      const pages = paginate(root, warn);
      expect(pages.map((p) => p.placed.map((placed) => placed.box.node))).toEqual([
        [header],
        [body],
      ]);
      expect(pages[0]!.placed[0]!.clipBottom).toBeUndefined();
      expect(warn.mock.calls.map(([message]) => message)).toEqual([HEADER_WITHOUT_FIRST_ROW]);
    },
  );

  it('does not repeat a header that cannot share a page with the first row', () => {
    const header = row(100, true);
    const rows = [row(700), ...Array.from({ length: 40 }, () => row())];
    const warn = vi.fn<(message: string) => void>();
    const root = page([el('pdf-table', {}, [header, ...rows], { columns: ['1fr'] }), pageNumber()]);
    const placed = paginate(root, warn).flatMap((p) => p.placed.map((laid) => laid.box.node));
    expect(placed).toEqual([header, ...rows]);
    expect(warn.mock.calls.map(([message]) => message)).toEqual([HEADER_WITHOUT_FIRST_ROW]);
  });

  it('still repeats a header that shares a page with the first row', () => {
    const header = row(100, true);
    const rows = [row(600), ...Array.from({ length: 40 }, () => row())];
    const warn = vi.fn<(message: string) => void>();
    const root = page([el('pdf-table', {}, [header, ...rows], { columns: ['1fr'] }), pageNumber()]);
    const pages = paginate(root, warn);
    expect(pages.length).toBeGreaterThan(1);
    for (const laid of pages) expect(laid.placed[0]!.box.node).toBe(header);
    expect(warn).not.toHaveBeenCalled();
  });

  it('sends layout and pagination warnings to the same ctx.warn', () => {
    const table = el(
      'pdf-table',
      {},
      [el('pdf-row', { 'padding-left': '4', height: '20' }, [el('pdf-cell')])],
      { columns: ['1fr'] },
    );
    const tall = el('pdf-view', { height: '2000', 'flex-direction': 'row' });
    const warn = vi.fn<(message: string) => void>();
    paginate(page([table, tall]), warn);
    expect(warn.mock.calls.map(([message]) => message)).toEqual([
      'ngpdf: ignored inside tables: pdf-row padding-left',
      'ngpdf: pdf-view is taller than a page and is cut at the bottom',
    ]);
  });

  it('stacks several header rows as one header', () => {
    const rows = Array.from({ length: 80 }, () => row());
    const root = page([
      el('pdf-table', {}, [row(10, true), row(15, true), ...rows], { columns: ['1fr'] }),
    ]);
    const pages = paginate(root);
    expect(pages.length).toBeGreaterThan(1);
    for (const laid of pages) {
      expect(laid.placed[0]!.box.h).toBe(10);
      expect(laid.placed[1]!.box.h).toBe(15);
      expect(laid.placed[1]!.y).toBeCloseTo(CONTENT_TOP + 10, 6);
      expect(laid.placed[2]!.y).toBeCloseTo(CONTENT_TOP + 25, 6);
    }
  });
});

describe('paginatePage: break-inside: avoid on wrappers', () => {
  const AREA = CONTENT_BOTTOM - CONTENT_TOP;
  const filler = (room: number): PdfNode => el('pdf-view', { height: String(AREA - room) });
  const block = (): PdfNode => el('pdf-view', { height: '20' });
  const nodesOn = (pages: PageLayout[]): PdfNode[][] =>
    pages.map((laid) => laid.placed.map((p) => p.box.node));

  it('moves a column view that does not fit here but fits a page to the next page whole', () => {
    const first = filler(30);
    const items = [block(), block(), block()];
    const pages = paginate(page([first, el('pdf-view', { 'break-inside': 'avoid' }, items)]));
    expect(nodesOn(pages)).toEqual([[first], items]);
    expect(pages[1]!.placed[0]!.y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('leaves a column view without break-inside: avoid split across pages', () => {
    const items = [block(), block(), block()];
    const pages = paginate(page([filler(30), el('pdf-view', {}, items)]));
    expect(nodesOn(pages)[1]).toEqual(items.slice(1));
  });

  it('moves a table with a header whole, its header drawn once', () => {
    const first = filler(50);
    const tableNode = table(3, true, { 'break-inside': 'avoid' });
    const pages = paginate(page([first, tableNode]));
    expect(nodesOn(pages)).toEqual([[first], tableNode.children]);
  });

  it('splits a kept view taller than a page as before, without a warning', () => {
    const warn = vi.fn<(message: string) => void>();
    const first = filler(30);
    const items = Array.from({ length: 50 }, block);
    const pages = paginate(page([first, el('pdf-view', { 'break-inside': 'avoid' }, items)]), warn);
    expect(nodesOn(pages)[0]).toEqual([first, items[0]]);
    expect(nodesOn(pages).flat()).toEqual([first, ...items]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps an inner view whole when the outer kept view is too tall to keep', () => {
    const items = Array.from({ length: 36 }, block);
    const inner = [block(), block(), block()];
    const outer = el('pdf-view', { 'break-inside': 'avoid' }, [
      ...items,
      el('pdf-view', { 'break-inside': 'avoid' }, inner),
    ]);
    const pages = paginate(page([outer]));
    // 36 rows of 20pt leave 49.89pt, room for two of the three inner rows.
    expect(nodesOn(pages)).toEqual([items, inner]);
  });

  it('counts the bottom padding of the views closing with a kept view', () => {
    const items = [block(), block()];
    const kept = el('pdf-view', { 'break-inside': 'avoid' }, items);
    const first = filler(50);
    const pages = paginate(page([first, el('pdf-view', { 'padding-bottom': '20' }, [kept])]));
    expect(nodesOn(pages)).toEqual([[first], items]);
  });
});

describe('paginatePage: transform', () => {
  const AREA = CONTENT_BOTTOM - CONTENT_TOP;
  const block = (): PdfNode => el('pdf-view', { height: '20' });
  const nodesOn = (pages: PageLayout[]): PdfNode[][] =>
    pages.map((laid) => laid.placed.map((p) => p.box.node));

  it('places a transformed column view as one unit, moved whole to the next page', () => {
    const first = el('pdf-view', { height: String(AREA - 30) });
    const stamp = el('pdf-view', { transform: 'rotate(-10deg)', 'background-color': '#eee' }, [
      block(),
      block(),
      block(),
    ]);
    const pages = paginate(page([first, stamp]));
    expect(nodesOn(pages)).toEqual([[first], [stamp]]);
    expect(pages[1]!.placed[0]!.y).toBeCloseTo(CONTENT_TOP, 6);
    // Its background is drawn with the unit, not sliced as a wrapper's.
    expect(pages.flatMap((laid) => laid.decorations)).toEqual([]);
  });

  it('cuts a transformed view taller than a page at the bottom, with a warning', () => {
    const warn = vi.fn<(message: string) => void>();
    const stamp = el('pdf-view', { transform: 'scale(0.5)' }, Array.from({ length: 50 }, block));
    const pages = paginate(page([stamp, pageNumber()]), warn);
    expect(nodesOn(pages)).toEqual([[stamp]]);
    expect(pages[0]!.placed[0]!.clipBottom).toBeCloseTo(CONTENT_BOTTOM, 6);
    expect(warn).toHaveBeenCalledWith(
      'ngpdf: pdf-view is taller than a page and is cut at the bottom',
    );
  });

  it('keeps a transformed pdf-text whole, as with break-inside: avoid', () => {
    const words = Array.from({ length: 10 }, (_, i) => `w${String(i)}`).join(' ');
    const paragraph = el('pdf-text', {
      width: '25',
      'font-size': '10',
      'line-height': '1',
      transform: 'rotate(5deg)',
    });
    const run = createNode('text', '', words);
    run.parent = paragraph;
    paragraph.children.push(run);
    const first = el('pdf-view', { height: String(AREA - 35) });
    const pages = paginate(page([first, paragraph]));
    expect(nodesOn(pages)).toEqual([[first], [paragraph]]);
    expect(pages[1]!.placed[0]!.box.text?.lines).toHaveLength(10);
  });

  it('keeps breaking a table with a transform between its rows', () => {
    const tableNode = table(60, false, { transform: 'rotate(90deg)' });
    const pages = paginate(page([tableNode]));
    expect(pages).toHaveLength(2);
    expect(nodesOn(pages).flat()).toEqual(tableNode.children);
  });
});

describe('paginatePage: overflow: hidden', () => {
  const AREA = CONTENT_BOTTOM - CONTENT_TOP;
  const block = (): PdfNode => el('pdf-view', { height: '20' });
  const nodesOn = (pages: PageLayout[]): PdfNode[][] =>
    pages.map((laid) => laid.placed.map((p) => p.box.node));

  it('places a clipping column view as one unit, moved whole to the next page', () => {
    const first = el('pdf-view', { height: String(AREA - 30) });
    const card = el('pdf-view', { overflow: 'hidden' }, [block(), block(), block()]);
    const pages = paginate(page([first, card]));
    expect(nodesOn(pages)).toEqual([[first], [card]]);
    expect(pages[1]!.placed[0]!.y).toBeCloseTo(CONTENT_TOP, 6);
    expect(pages.flatMap((laid) => laid.decorations)).toEqual([]);
  });

  it('cuts a clipping view taller than a page at the bottom, with a warning', () => {
    const warn = vi.fn<(message: string) => void>();
    const items = Array.from({ length: 50 }, block);
    const card = el('pdf-view', { overflow: 'hidden' }, items);
    const pages = paginate(page([card, pageNumber()]), warn);
    expect(nodesOn(pages)).toEqual([[card]]);
    expect(pages[0]!.placed[0]!.clipBottom).toBeCloseTo(CONTENT_BOTTOM, 6);
    expect(warn).toHaveBeenCalledWith(
      'ngpdf: pdf-view is taller than a page and is cut at the bottom',
    );
  });

  it('breaks before and after a clipping view when an element inside asks for it', () => {
    const before = block();
    const inner = el('pdf-view', { height: '20' }, [], { breakBefore: true, breakAfter: true });
    const card = el('pdf-view', { overflow: 'hidden' }, [block(), inner]);
    const after = block();
    expect(nodesOn(paginate(page([before, card, after])))).toEqual([[before], [card], [after]]);
  });

  it('keeps paginating a table with overflow: hidden by rows', () => {
    const tableNode = table(60, false, { overflow: 'hidden' });
    const pages = paginate(page([tableNode]));
    expect(pages).toHaveLength(2);
    expect(nodesOn(pages).flat()).toEqual(tableNode.children);
  });
});

describe('paginatePage: break-after: avoid', () => {
  // Without a page number, the content area is the page height less the padding.
  const AREA = A4_HEIGHT - 2 * PADDING;
  const filler = (room: number): PdfNode => el('pdf-view', { height: String(AREA - room) });
  const block = (height = 20, style: Record<string, string> = {}): PdfNode =>
    el('pdf-view', { height: String(height), ...style });
  const avoid = { 'break-after': 'avoid' };
  const nodesOn = (pages: PageLayout[]): PdfNode[][] =>
    pages.map((laid) => laid.placed.map((p) => p.box.node));

  /** A text of `lines` lines, one word per line, each 10pt high. */
  function paragraph(lines: number, style: Record<string, string> = {}): PdfNode {
    const words = Array.from({ length: lines }, (_, i) => `w${String(i)}`).join(' ');
    const node = el('pdf-text', { width: '25', 'font-size': '10', 'line-height': '1', ...style });
    const run = createNode('text', '', words);
    run.parent = node;
    node.children.push(run);
    return node;
  }

  it('moves a unit to the next page with the one after it when that one does not fit', () => {
    const first = filler(30);
    const [heading, body] = [block(20, avoid), block()];
    expect(nodesOn(paginate(page([first, heading, body])))).toEqual([[first], [heading, body]]);
  });

  it('leaves the unit where it is without avoid, or when the next one fits too', () => {
    const first = filler(30);
    const [heading, body] = [block(), block()];
    expect(nodesOn(paginate(page([first, heading, body])))).toEqual([[first, heading], [body]]);
    const roomy = filler(45);
    const [kept, small] = [block(20, avoid), block()];
    expect(nodesOn(paginate(page([roomy, kept, small])))).toEqual([[roomy, kept, small]]);
  });

  it('needs only the first line group of a split text after it to fit', () => {
    const tight = filler(35);
    const [heading, text] = [block(20, avoid), paragraph(10)];
    const moved = paginate(page([tight, heading, text]));
    expect(moved[0]!.placed.map((p) => p.box.node)).toEqual([tight]);
    expect(moved[1]!.placed[0]!.box.node).toBe(heading);
    const roomy = filler(45);
    const [stays, after] = [block(20, avoid), paragraph(10)];
    const kept = paginate(page([roomy, stays, after]));
    // 25pt left after the heading: the first two lines.
    expect(kept[0]!.placed.map((p) => p.box.node)).toEqual([roomy, stays, after]);
  });

  it('counts the header of a table after it', () => {
    const tight = filler(50);
    const [heading, rows] = [block(20, avoid), table(3)];
    expect(paginate(page([tight, heading, rows]))[0]!.placed.map((p) => p.box.node)).toEqual([
      tight,
    ]);
    const roomy = filler(65);
    const [stays, more] = [block(20, avoid), table(3)];
    const pages = paginate(page([roomy, stays, more]));
    expect(pages[0]!.placed.map((p) => p.box.node).slice(0, 2)).toEqual([roomy, stays]);
  });

  it('counts the repeated header when joined rows would move to the next page', () => {
    const header = row(20, true);
    const first = row();
    // Joined, the two rows fit a page only without the header that repeats above them.
    const joinedRow = el('pdf-row', { height: String(AREA - 50), 'break-after': 'avoid' }, [
      el('pdf-cell'),
    ]);
    const last = row(40);
    const root = page([
      el('pdf-table', {}, [header, first, joinedRow, last], { columns: ['1fr'] }),
    ]);
    expect(nodesOn(paginate(root))).toEqual([
      [header, first, joinedRow],
      [header, last],
    ]);
  });

  it('counts the header once when joined rows start at the first body row', () => {
    const first = el('pdf-view', { height: '30' });
    const header = row(20, true);
    // Header and both rows fit a page with 1pt to spare; counting the header twice would not.
    const joinedRow = el('pdf-row', { height: String(AREA - 61), 'break-after': 'avoid' }, [
      el('pdf-cell'),
    ]);
    const last = row(40);
    const table = el('pdf-table', {}, [header, joinedRow, last], { columns: ['1fr'] });
    expect(nodesOn(paginate(page([first, table])))).toEqual([[first], [header, joinedRow, last]]);
  });

  it('moves a chain of units joined by avoid with the first unit after them', () => {
    const first = filler(45);
    const [h1, h2, body] = [block(20, avoid), block(20, avoid), block()];
    expect(nodesOn(paginate(page([first, h1, h2, body])))).toEqual([[first], [h1, h2, body]]);
  });

  it('ignores a chain taller than a page', () => {
    const [first, tall, body] = [block(10), block(AREA - 30, avoid), block(40)];
    expect(nodesOn(paginate(page([first, tall, body])))).toEqual([[first, tall], [body]]);
  });

  it('gives way to a page break between the units', () => {
    const first = filler(30);
    const [heading, body] = [block(20, avoid), block(20, { 'break-before': 'page' })];
    expect(nodesOn(paginate(page([first, heading, body])))).toEqual([[first, heading], [body]]);
  });

  it('never moves a unit at the top of a page', () => {
    const [heading, body] = [block(AREA - 10, avoid), block()];
    expect(nodesOn(paginate(page([heading, body])))).toEqual([[heading], [body]]);
  });

  it('keeps the last unit of a wrapper with what follows the wrapper', () => {
    const first = filler(50);
    const [a, b, c] = [block(), block(), block()];
    const pages = paginate(page([first, el('pdf-view', avoid, [a, b]), c]));
    expect(nodesOn(pages)).toEqual([
      [first, a],
      [b, c],
    ]);
  });

  it('keeps the last line group of a split text with what follows it', () => {
    // The whole text fits in the 45pt left, but not with the 20pt block after it.
    const first = filler(45);
    const [text, body] = [paragraph(4, avoid), block()];
    const pages = paginate(page([first, text, body]));
    const lines = (laid: PageLayout) =>
      laid.placed.flatMap((p) => p.box.text?.lines.map((line) => line.text) ?? []);
    expect(lines(pages[0]!)).toEqual(['w0', 'w1']);
    expect(lines(pages[1]!)).toEqual(['w2', 'w3']);
    expect(pages[1]!.placed.at(-1)!.box.node).toBe(body);
  });

  it('leaves the tail of a text carried from an earlier page where its plan put it', () => {
    // Groups [w0 w1], [w2] and [w3 w4]: the text breaks after w1, so w2 opens the second page.
    const first = filler(25);
    const text = paragraph(5, avoid);
    // The last group fits with the block only on an empty page.
    const body = block(AREA - 25);
    const pages = paginate(page([first, text, body]));
    const lines = (laid: PageLayout) =>
      laid.placed.flatMap((p) => p.box.text?.lines.map((line) => line.text) ?? []);
    expect(lines(pages[0]!)).toEqual(['w0', 'w1']);
    expect(lines(pages[1]!)).toEqual(['w2', 'w3', 'w4']);
    expect(nodesOn(pages)[2]).toEqual([body]);
  });

  it('keeps a whole row with the next one when one of its cells asks for it', () => {
    const first = filler(30);
    const asking = el('pdf-row', { height: '20' }, [el('pdf-cell', avoid)]);
    const next = row();
    const rows = el('pdf-table', {}, [asking, next], { columns: ['1fr'] });
    expect(nodesOn(paginate(page([first, rows])))).toEqual([[first], [asking, next]]);
  });

  it('counts a kept wrapper after it with its whole height', () => {
    const first = filler(50);
    const heading = block(20, avoid);
    const items = [block(), block()];
    const pages = paginate(
      page([first, heading, el('pdf-view', { 'break-inside': 'avoid' }, items)]),
    );
    expect(nodesOn(pages)).toEqual([[first], [heading, ...items]]);
  });
});

describe('paginatePage: min-presence-ahead', () => {
  const AREA = A4_HEIGHT - 2 * PADDING;
  const filler = (room: number): PdfNode => el('pdf-view', { height: String(AREA - room) });
  const block = (height = 20, style: Record<string, string> = {}): PdfNode =>
    el('pdf-view', { height: String(height), ...style });
  const ahead = (value: number) => ({ 'min-presence-ahead': String(value) });
  const nodesOn = (pages: PageLayout[]): PdfNode[][] =>
    pages.map((laid) => laid.placed.map((p) => p.box.node));

  it('moves an element to the next sheet when less than the value is left below it', () => {
    // 50pt left: 30pt below the heading, less than 40.
    const first = filler(50);
    const [heading, body] = [block(20, ahead(40)), block(10)];
    expect(nodesOn(paginate(page([first, heading, body])))).toEqual([[first], [heading, body]]);
  });

  it('leaves it where it is when the value is left below it, or with the default 0', () => {
    const first = filler(60);
    const [heading, body] = [block(20, ahead(40)), block(10)];
    expect(nodesOn(paginate(page([first, heading, body])))).toEqual([[first, heading, body]]);
    const tight = filler(25);
    const [plain, after] = [block(20), block(10)];
    expect(nodesOn(paginate(page([tight, plain, after])))).toEqual([[tight, plain], [after]]);
  });

  it('never moves the first unit on a sheet or the last unit of the page', () => {
    const [top, body] = [block(AREA - 10, ahead(40)), block(5)];
    expect(nodesOn(paginate(page([top, body])))).toEqual([[top, body]]);
    const first = filler(50);
    const last = block(20, ahead(40));
    expect(nodesOn(paginate(page([first, last])))).toEqual([[first, last]]);
  });

  it('never moves an element a forced page break follows', () => {
    const first = filler(50);
    const [own, body] = [block(20, { ...ahead(40), 'break-after': 'page' }), block(10)];
    expect(nodesOn(paginate(page([first, own, body])))).toEqual([[first, own], [body]]);
    const tight = filler(50);
    const [heading, next] = [block(20, ahead(40)), block(10, { 'break-before': 'page' })];
    expect(nodesOn(paginate(page([tight, heading, next])))).toEqual([[tight, heading], [next]]);
    // On a column view, its own break after counts too.
    const roomy = filler(70);
    const [a, b] = [block(), block()];
    const section = el('pdf-view', { ...ahead(40), 'break-after': 'page' }, [a, b]);
    const after = block(5);
    expect(nodesOn(paginate(page([roomy, section, after])))).toEqual([[roomy, a, b], [after]]);
    // A break before a column view after it is asked by the view, not by its first unit.
    const close = filler(50);
    const title = block(20, ahead(40));
    const [c, d] = [block(), block()];
    const chapter = el('pdf-view', { 'break-before': 'page' }, [c, d]);
    expect(nodesOn(paginate(page([close, title, chapter])))).toEqual([
      [close, title],
      [c, d],
    ]);
  });

  it('measures the room above the page number and fixed bottom views', () => {
    // 60pt left of the padding box, but the page number and footer take 9 + 15 of it.
    const first = filler(60);
    const footer = el('pdf-view', { height: '15' }, [], { fixed: 'bottom' });
    const [heading, body] = [block(20, ahead(30)), block(5)];
    const pages = paginate(page([first, heading, body, footer, pageNumber()]));
    const flow = pages.map((laid) =>
      laid.placed.map((p) => p.box.node).filter((node) => node !== footer),
    );
    expect(flow).toEqual([[first], [heading, body]]);
  });

  it('moves a column view whole when it would end too close to the bottom', () => {
    const first = filler(70);
    const [a, b] = [block(), block()];
    const section = el('pdf-view', ahead(40), [a, b]);
    const after = block(5);
    expect(nodesOn(paginate(page([first, section, after])))).toEqual([[first], [a, b, after]]);
  });

  it('leaves an element that does not fit the sheet to the usual flow', () => {
    const first = filler(10);
    const [heading, body] = [block(20, ahead(40)), block(5)];
    expect(nodesOn(paginate(page([first, heading, body])))).toEqual([[first], [heading, body]]);
  });

  it('moves a table row, with the header repeated above it on the next sheet', () => {
    const header = row(20, true);
    const rows = Array.from({ length: 3 }, () => row());
    const asking = el('pdf-row', { height: '20', ...ahead(30) }, [el('pdf-cell')]);
    const last = row();
    // Header and four rows fill all but 25pt: 5pt left below the asking row.
    const first = filler(125);
    const rowsTable = el('pdf-table', {}, [header, ...rows, asking, last], { columns: ['1fr'] });
    expect(nodesOn(paginate(page([first, rowsTable])))).toEqual([
      [first, header, ...rows],
      [header, asking, last],
    ]);
  });

  it('counts a value on a cell for its row', () => {
    const first = filler(30);
    const asking = el('pdf-row', { height: '20' }, [el('pdf-cell', ahead(20))]);
    const next = row();
    const rows = el('pdf-table', {}, [asking, next], { columns: ['1fr'] });
    expect(nodesOn(paginate(page([first, rows])))).toEqual([[first], [asking, next]]);
  });

  it("ignores a header row's own value", () => {
    const header = el('pdf-row', { height: '20', ...ahead(AREA) }, [el('pdf-cell')], {
      header: true,
    });
    const body = row();
    const first = filler(100);
    const rows = el('pdf-table', {}, [header, body, row()], { columns: ['1fr'] });
    expect(nodesOn(paginate(page([first, rows])))[0]).toEqual([
      first,
      header,
      body,
      rows.children[2],
    ]);
    // A table of header rows only lays them out as plain rows: the value is still ignored.
    const tight = filler(50);
    const only = el('pdf-row', { height: '20', ...ahead(40) }, [el('pdf-cell')], {
      header: true,
    });
    const after = block(5);
    const plain = el('pdf-table', {}, [only], { columns: ['1fr'] });
    expect(nodesOn(paginate(page([tight, plain, after])))).toEqual([[tight, only, after]]);
  });

  it('moves the break-after: avoid chain that ends at a moved element with it', () => {
    const first = filler(70);
    const kicker = block(20, { 'break-after': 'avoid' });
    const [heading, body] = [block(20, ahead(40)), block(5)];
    expect(nodesOn(paginate(page([first, kicker, heading, body])))).toEqual([
      [first],
      [kicker, heading, body],
    ]);
  });

  it('leaves a break-after: avoid chain too tall for a page where it is', () => {
    // Moving the kicker and heading would not keep them with the tall block: it needs a sheet
    // of its own either way, so the move would only add a sheet.
    const first = filler(50);
    const kicker = block(10, { 'break-after': 'avoid' });
    const heading = block(10, { ...ahead(40), 'break-after': 'avoid' });
    const tall = block(AREA - 5);
    expect(nodesOn(paginate(page([first, kicker, heading, tall])))).toEqual([
      [first, kicker, heading],
      [tall],
    ]);
  });

  /** A text of `lines` lines, one word per line, each 10pt high. */
  const text = (lines: number, style: Record<string, string> = {}): PdfNode => {
    const words = Array.from({ length: lines }, (_, i) => `w${String(i)}`).join(' ');
    const node = el('pdf-text', { width: '25', 'font-size': '10', 'line-height': '1', ...style });
    const run = createNode('text', '', words);
    run.parent = node;
    node.children.push(run);
    return node;
  };

  it('moves a text that fits whole, and leaves one split across sheets where it ends', () => {
    const first = filler(40);
    const [heading, body] = [text(2, ahead(30)), block(5)];
    expect(nodesOn(paginate(page([first, heading, body])))).toEqual([[first], [heading, body]]);
    // Groups [w0 w1], [w2] and [w3 w4]: the tail lands on the second sheet, near its bottom.
    const tall = filler(25);
    const long = text(5, ahead(AREA));
    const after = block(5);
    const pages = paginate(page([tall, long, after]));
    expect(nodesOn(pages)[1]).toEqual([long, long, after]);
  });

  it('leaves the tail of a carried text where its plan put it, with the unit joined to it', () => {
    // Groups [w0 w1], [w2] and [w3 w4]: the text breaks after w1, so w2 opens the second sheet.
    // The block joined to the last group by break-after: avoid asks for more room than is left
    // below it there; moving the chain would leave that sheet with w2 alone, under `widows`.
    const first = filler(25);
    const long = text(5, { 'break-after': 'avoid' });
    const asking = block(10, ahead(AREA - 30));
    const after = block(5);
    const pages = paginate(page([first, long, asking, after]));
    const lines = (laid: PageLayout) =>
      laid.placed.flatMap((p) => p.box.text?.lines.map((line) => line.text) ?? []);
    expect(lines(pages[0]!)).toEqual(['w0', 'w1']);
    expect(lines(pages[1]!)).toEqual(['w2', 'w3', 'w4']);
    expect(nodesOn(pages)[1]).toEqual([long, long, asking, after]);
  });
});

describe('paginatePage: page breaks', () => {
  it('starts a new page at breakBefore', () => {
    const first = el('pdf-view', { height: '20' });
    const second = el('pdf-view', { height: '20', 'break-before': 'page' });
    const pages = paginate(page([first, second]));
    expect(pages).toHaveLength(2);
    expect(pages[0]!.placed.map((p) => p.box.node)).toEqual([first]);
    expect(pages[1]!.placed.map((p) => p.box.node)).toEqual([second]);
    expect(pages[1]!.placed[0]!.y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('takes breakBefore from the element prop as well', () => {
    const second = el('pdf-view', { height: '20' }, [], { breakBefore: true });
    const pages = paginate(page([el('pdf-view', { height: '20' }), second]));
    expect(pages[1]!.placed[0]!.box.node).toBe(second);
  });

  it('adds no empty page for breakBefore on the first unit', () => {
    const pages = paginate(page([el('pdf-view', { height: '20', 'break-before': 'page' })]));
    expect(pages).toHaveLength(1);
  });

  it('breaks before a wrapper that asks for it', () => {
    const inner = el('pdf-view', { height: '20' });
    const wrapper = el('pdf-view', { 'break-before': 'page' }, [inner]);
    const pages = paginate(page([el('pdf-view', { height: '20' }), wrapper]));
    expect(pages[1]!.placed.map((p) => p.box.node)).toEqual([inner]);
  });

  it('breaks before a table row whose cell asks for it', () => {
    const second = el('pdf-row', { height: '20' }, [el('pdf-cell', { 'break-before': 'page' })]);
    const tableNode = el('pdf-table', {}, [row(), second], { columns: ['1fr'] });
    const pages = paginate(page([tableNode]));
    expect(pages).toHaveLength(2);
    expect(pages[1]!.placed.map((p) => p.box.node)).toEqual([second]);
  });

  it('breaks before a row view when an element deep inside it asks for it', () => {
    const text = el('pdf-text', {}, [], { breakBefore: true });
    const rowView = el('pdf-view', { 'flex-direction': 'row', height: '20' }, [
      el('pdf-view', {}, [text]),
    ]);
    const pages = paginate(page([el('pdf-view', { height: '20' }), rowView]));
    expect(pages).toHaveLength(2);
    expect(pages[1]!.placed.map((p) => p.box.node)).toEqual([rowView]);
  });

  it('breaks before a table whose repeated header row has a cell that asks for it', () => {
    const header = el('pdf-row', { height: '20' }, [el('pdf-cell', { 'break-before': 'page' })], {
      header: true,
    });
    const body = row();
    const tableNode = el('pdf-table', {}, [header, body], { columns: ['1fr'] });
    const first = el('pdf-view', { height: '20' });
    const pages = paginate(page([first, tableNode]));
    expect(pages.map((laid) => laid.placed.map((p) => p.box.node))).toEqual([
      [first],
      [header, body],
    ]);
    expect(pages[1]!.placed[0]!.y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('breaks once before a table whose header row has break-before, not where it repeats', () => {
    const header = el('pdf-row', { height: '20', 'break-before': 'page' }, [el('pdf-cell')], {
      header: true,
    });
    const rows = Array.from({ length: 60 }, () => row());
    const tableNode = el('pdf-table', {}, [header, ...rows], { columns: ['1fr'] });
    const first = el('pdf-view', { height: '20' });
    const pages = paginate(page([first, tableNode]));
    expect(pages).toHaveLength(3);
    expect(pages[0]!.placed.map((p) => p.box.node)).toEqual([first]);
    expect(pages[1]!.placed[0]!.box.node).toBe(header);
    expect(pages[1]!.placed[1]!.box.node).toBe(rows[0]);
    // The second sheet is full: the header repeats on the third without a sheet of its own.
    const rowsPerPage = Math.floor((A4_HEIGHT - 2 * PADDING - 20) / 20);
    expect(pages[1]!.placed).toHaveLength(1 + rowsPerPage);
    expect(pages[2]!.placed[0]!.box.node).toBe(header);
  });

  it('ignores break-before on an absolute box in a repeated header row', () => {
    const marker = el('pdf-view', {
      position: 'absolute',
      width: '10',
      height: '10',
      'break-before': 'page',
    });
    const header = el('pdf-row', { height: '20' }, [el('pdf-cell', {}, [marker])], {
      header: true,
    });
    const rows = Array.from({ length: 40 }, () => row());
    const tableNode = el('pdf-table', {}, [header, ...rows], { columns: ['1fr'] });
    const first = el('pdf-view', { height: '20' });
    const pages = paginate(page([first, tableNode]));
    // No break before the table, and none where the header repeats on the second sheet.
    expect(pages).toHaveLength(2);
    expect(pages[0]!.placed.slice(0, 2).map((p) => p.box.node)).toEqual([first, header]);
    expect(pages[1]!.placed[0]!.box.node).toBe(header);
    expect(pages[1]!.placed[0]!.y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('starts a new page after break-after: page', () => {
    const first = el('pdf-view', { height: '20', 'break-after': 'page' });
    const second = el('pdf-view', { height: '20' });
    const pages = paginate(page([first, second]));
    expect(pages.map((laid) => laid.placed.map((p) => p.box.node))).toEqual([[first], [second]]);
    expect(pages[1]!.placed[0]!.y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('takes breakAfter from the element prop as well', () => {
    const first = el('pdf-view', { height: '20' }, [], { breakAfter: true });
    const pages = paginate(page([first, el('pdf-view', { height: '20' })]));
    expect(pages).toHaveLength(2);
  });

  it('adds no empty page for break-after on the last unit', () => {
    const last = el('pdf-view', { height: '20', 'break-after': 'page' });
    const pages = paginate(page([el('pdf-view', { height: '20' }), last]));
    expect(pages).toHaveLength(1);
  });

  it('does not break after break-after: auto', () => {
    const first = el('pdf-view', { height: '20', 'break-after': 'auto' });
    expect(paginate(page([first, el('pdf-view', { height: '20' })]))).toHaveLength(1);
  });

  it('breaks after the last unit of a wrapper that asks for it', () => {
    const [a, b, c] = [1, 2, 3].map(() => el('pdf-view', { height: '20' }));
    const wrapper = el('pdf-view', { 'break-after': 'page' }, [a!, b!]);
    const pages = paginate(page([wrapper, c!]));
    expect(pages.map((laid) => laid.placed.map((p) => p.box.node))).toEqual([[a, b], [c]]);
  });

  it('breaks after a table row whose cell asks for it', () => {
    const first = el('pdf-row', { height: '20' }, [el('pdf-cell', { 'break-after': 'page' })]);
    const second = row();
    const pages = paginate(page([el('pdf-table', {}, [first, second], { columns: ['1fr'] })]));
    expect(pages.map((laid) => laid.placed.map((p) => p.box.node))).toEqual([[first], [second]]);
  });

  it('puts a unit taller than a page on its own page, clipped, with one warning', () => {
    const before = el('pdf-view', { height: '20' });
    const tall = el('pdf-view', { 'flex-direction': 'row', height: '2000' }, [
      el('pdf-view', { height: '2000', width: '50' }),
    ]);
    const after = el('pdf-view', { height: '20' });
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(page([before, tall, after, pageNumber()]), warn);
    expect(pages).toHaveLength(3);
    expect(pages[1]!.placed).toHaveLength(1);
    const placed = pages[1]!.placed[0]!;
    expect(placed.box.node).toBe(tall);
    expect(placed.y).toBeCloseTo(CONTENT_TOP, 6);
    expect(placed.clipBottom).toBeCloseTo(CONTENT_BOTTOM, 6);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'ngpdf: pdf-view is taller than a page and is cut at the bottom',
    );
    expect(pages[2]!.placed[0]!.box.node).toBe(after);
    expect(pages[0]!.placed[0]!.clipBottom).toBeUndefined();
  });

  it('keeps the vertical offsets between units from the full layout', () => {
    const a = el('pdf-view', { height: '20', 'margin-top': '7' });
    const b = el('pdf-view', { height: '20', 'margin-top': '5' });
    const wrapper = el('pdf-view', { gap: '3' }, [a, b]);
    const placed = paginate(page([wrapper]))[0]!.placed;
    expect(placed[0]!.y).toBeCloseTo(CONTENT_TOP + 7, 6);
    expect(placed[1]!.y).toBeCloseTo(CONTENT_TOP + 7 + 20 + 3 + 5, 6);
  });

  it('starts a unit moved to a new page at the content top', () => {
    const units = Array.from({ length: 40 }, () =>
      el('pdf-view', { height: '20', 'margin-top': '10' }),
    );
    const pages = paginate(page(units));
    expect(pages).toHaveLength(2);
    expect(pages[0]!.placed[0]!.y).toBeCloseTo(CONTENT_TOP + 10, 6);
    expect(pages[1]!.placed[0]!.y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('treats a row pdf-view as one unit and recurses into column ones', () => {
    const cells = [el('pdf-text'), el('pdf-text')];
    const rowView = el('pdf-view', { 'flex-direction': 'row' }, cells);
    const column = el('pdf-view', {}, [el('pdf-view', { height: '5' }), rowView]);
    const placed = paginate(page([column]))[0]!.placed;
    expect(placed.map((p) => p.box.node)).toEqual([column.children[0], rowView]);
  });

  it('keeps an empty column pdf-view as a unit', () => {
    const spacer = el('pdf-view', { height: '30', 'background-color': '#eee' });
    const placed = paginate(page([spacer]))[0]!.placed;
    expect(placed.map((p) => p.box.node)).toEqual([spacer]);
  });

  it('places the whole content as one unit when the page is a row', () => {
    const a = el('pdf-view', { width: '50', height: '20' });
    const b = el('pdf-view', { width: '50', height: '30' });
    const pages = paginate(page([a, b], { padding: '36', 'flex-direction': 'row' }));
    expect(pages[0]!.placed).toHaveLength(1);
    const unit = pages[0]!.placed[0]!;
    expect(unit.box.children.map((c) => c.node)).toEqual([a, b]);
    expect([unit.x, unit.y, unit.box.h]).toEqual([36, 36, 30]);
    // Yoga keeps sizes as float32.
    expect(unit.box.w).toBeCloseTo(595.28 - 72, 3);
    expect(unit.box.style.backgroundColor).toBeNull();
  });

  it('produces one page when there are no units', () => {
    const pages = paginate(page([pageNumber()]));
    expect(pages).toHaveLength(1);
    expect(pages[0]!.placed).toEqual([]);
    expect(pages[0]!.pageNumber).toBeDefined();
  });

  it('moves a unit whose closing wrapper does not fit', () => {
    // The last 20pt unit fits at 765.89, but the wrapper's 10pt bottom padding would not.
    const filler = el('pdf-view', { height: '740' });
    const last = el('pdf-view', { height: '20' });
    const wrapper = el('pdf-view', { 'padding-bottom': '10' }, [last]);
    const pages = paginate(page([filler, wrapper, pageNumber()]));
    expect(pages[1]!.placed.map((p) => p.box.node)).toEqual([last]);
  });
});

describe('paginatePage: page number', () => {
  it('reserves its height and sits at the bottom right of the content area', () => {
    const number = pageNumber();
    const pages = paginate(page([el('pdf-view', { height: '20' }), number]));
    const placed = pages[0]!.pageNumber!;
    expect(placed.box.node).toBe(number);
    expect(placed.x).toBeCloseTo(PADDING, 6);
    expect(placed.y).toBeCloseTo(CONTENT_BOTTOM, 6);
    expect(placed.box.w).toBeCloseTo(595.28 - 72, 3);
    expect(placed.box.h).toBe(NUMBER_HEIGHT);
    expect(placed.box.style.textAlign).toBe('right');
    // It is not laid out with the content, so it adds no offset to it.
    expect(pages[0]!.placed).toHaveLength(1);
  });

  it('is one line of its font high when no height is set', () => {
    const pages = paginate(page([pageNumber({ 'font-size': '10', 'padding-top': '4' })]));
    expect(pages[0]!.pageNumber!.box.h).toBeCloseTo(4 + 12, 6);
  });

  it('keeps an explicit text-align', () => {
    const pages = paginate(page([pageNumber({ 'text-align': 'center' })]));
    expect(pages[0]!.pageNumber!.box.style.textAlign).toBe('center');
  });

  it('keeps a text-align inherited from the page', () => {
    const pages = paginate(page([pageNumber()], { padding: '36', 'text-align': 'center' }));
    expect(pages[0]!.pageNumber!.box.style.textAlign).toBe('center');
  });

  it('leaves a pdf-page-number below a direct child in the flow, without a warning', () => {
    const nested = pageNumber();
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(page([el('pdf-view', {}, [el('pdf-view', {}, [nested])])]), warn);
    expect(warn).not.toHaveBeenCalled();
    expect(pages[0]!.pageNumber).toBeUndefined();
    expect(pages[0]!.placed).toHaveLength(1);
  });

  it('is the same on every page', () => {
    const pages = paginate(page([table(100), pageNumber()]));
    expect(pages.length).toBeGreaterThan(1);
    expect(new Set(pages.map((p) => p.pageNumber))).toHaveProperty('size', 1);
  });

  it('is absent when the page has none', () => {
    expect(paginate(page([]))[0]!.pageNumber).toBeUndefined();
  });
});

describe('paginatePage: decorations', () => {
  it('slices a wrapper background into one piece per page', () => {
    const children = Array.from({ length: 50 }, () => el('pdf-view', { height: '20' }));
    const wrapper = el(
      'pdf-view',
      { 'background-color': '#eee', padding: '10', gap: '5', 'border-width': '1' },
      children,
    );
    const pages = paginate(page([wrapper, pageNumber()]));
    expect(pages).toHaveLength(2);
    const pieces = pages.map((p) => p.decorations);
    expect(pieces.map((d) => d.length)).toEqual([1, 1]);
    const [first, second] = [pieces[0]![0]!, pieces[1]![0]!];
    const fullHeight = 11 + 50 * 20 + 49 * 5 + 11;
    // The gap between the last child on page 1 and the first on page 2 is cut.
    expect(first.box.h + second.box.h).toBeCloseTo(fullHeight - 5, 6);
    expect(first.box.node).toBe(wrapper);
    expect(first.box.children).toEqual([]);
    expect([first.x, first.y]).toEqual([PADDING, CONTENT_TOP]);
    expect(first.sliceTop).toBe(false);
    expect(first.sliceBottom).toBe(true);
    expect(second.y).toBeCloseTo(CONTENT_TOP, 6);
    expect(second.sliceTop).toBe(true);
    expect(second.sliceBottom).toBe(false);
    // Page 1's piece ends at its last child, page 2's at the wrapper's padding and border.
    expect(first.y + first.box.h).toBeCloseTo(bottom(pages[0]!.placed.at(-1)!), 6);
    expect(second.y + second.box.h).toBeCloseTo(bottom(pages[1]!.placed.at(-1)!) + 11, 6);
  });

  it('drops the row gap at a page break', () => {
    const children = Array.from({ length: 50 }, () => el('pdf-view', { height: '20' }));
    const wrapper = el('pdf-view', { 'row-gap': '5', 'column-gap': '40' }, children);
    const pages = paginate(page([wrapper, pageNumber()]));
    expect(pages).toHaveLength(2);
    const [first, second] = pages.map((p) => p.placed);
    expect(second![0]!.y).toBeCloseTo(CONTENT_TOP, 6);
    expect(second![1]!.y - bottom(second![0]!)).toBeCloseTo(5, 6);
    expect(first![1]!.y - bottom(first![0]!)).toBeCloseTo(5, 6);
  });

  it('extends a sliced outer piece below the inner wrappers that close on its page', () => {
    const cards = Array.from({ length: 12 }, () =>
      el('pdf-view', { padding: '10', 'border-width': '2', 'background-color': '#ddd' }, [
        el('pdf-view', { height: '80' }),
      ]),
    );
    const section = el('pdf-view', { 'background-color': '#eee', gap: '6' }, cards);
    const pages = paginate(page([section, pageNumber()]));
    expect(pages.length).toBeGreaterThan(1);
    const [outer, ...inner] = pages[0]!.decorations;
    expect(outer!.box.node).toBe(section);
    expect(outer!.sliceBottom).toBe(true);
    expect(inner.length).toBeGreaterThan(0);
    for (const piece of inner) {
      expect(outer!.y + outer!.box.h).toBeGreaterThanOrEqual(piece.y + piece.box.h - 1e-6);
    }
    // Page 1 ends with a whole card, so the section piece ends at its bottom border.
    const lastCard = inner.at(-1)!;
    expect(lastCard.sliceBottom).toBe(false);
    expect(outer!.y + outer!.box.h).toBeCloseTo(lastCard.y + lastCard.box.h, 6);
  });

  it('keeps the padding of a wrapper that opens on a new page', () => {
    const inner = el('pdf-view', { height: '20' });
    const wrapper = el('pdf-view', { 'border-width': '2', padding: '8', 'margin-top': '50' }, [
      inner,
    ]);
    const pages = paginate(page([el('pdf-view', { height: '760' }), wrapper]));
    expect(pages).toHaveLength(2);
    expect(pages[1]!.decorations[0]!.y).toBeCloseTo(CONTENT_TOP, 6);
    expect(pages[1]!.placed[0]!.y).toBeCloseTo(CONTENT_TOP + 10, 6);
  });

  it('draws nothing for a wrapper with no background or border', () => {
    const pages = paginate(page([el('pdf-view', {}, [el('pdf-view', { height: '20' })])]));
    expect(pages[0]!.decorations).toEqual([]);
  });

  it('draws a table border on every page it runs onto', () => {
    const pages = paginate(page([table(100, true, { 'border-width': '1' })]));
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.every((p) => p.decorations.length === 1)).toBe(true);
  });

  it('orders nested wrapper pieces outer first', () => {
    const inner = el('pdf-view', { 'background-color': '#ddd' }, [
      el('pdf-view', { height: '20' }),
    ]);
    const outer = el('pdf-view', { 'background-color': '#eee' }, [inner]);
    const decorations = paginate(page([outer]))[0]!.decorations;
    expect(decorations.map((d) => d.box.node)).toEqual([outer, inner]);
  });

  it('cuts a wrapper piece at the content bottom when its unit is clipped', () => {
    const wrapper = el('pdf-view', { 'background-color': '#eee' }, [
      el('pdf-view', { height: '2000', 'flex-direction': 'row' }),
    ]);
    const pages = paginate(page([wrapper, pageNumber()]));
    const piece = pages[0]!.decorations[0]!;
    expect(piece.y + piece.box.h).toBeCloseTo(CONTENT_BOTTOM, 6);
  });

  it('paints the page background under everything on every page', () => {
    const root = page([table(100)], { padding: '36', 'background-color': '#fafafa' });
    const pages = paginate(root);
    for (const laid of pages) {
      const first = laid.decorations[0]!;
      expect(first.box.node).toBe(root);
      expect([first.x, first.y, first.box.w, first.box.h]).toEqual([0, 0, 595.28, A4_HEIGHT]);
      expect(first.box.children).toEqual([]);
    }
  });
});

describe('page geometry', () => {
  it('swaps the size for landscape', () => {
    const pages = paginate(page([], {}, { size: 'A4', orientation: 'landscape' }));
    expect([pages[0]!.width, pages[0]!.height]).toEqual([A4_HEIGHT, 595.28]);
  });

  it('takes a [width, height] size and defaults to A4 portrait', () => {
    expect(pageSize(el('pdf-page', {}, [], { size: [300, 400] }))).toEqual({
      width: 300,
      height: 400,
    });
    expect(pageSize(el('pdf-page'))).toEqual({ width: 595.28, height: A4_HEIGHT });
    expect(pageSize(el('pdf-page', {}, [], { size: 'Letter' }))).toEqual({
      width: 612,
      height: 792,
    });
  });

  function sizeOf(size: unknown, orientation?: string): [number, number] {
    const { width, height } = pageSize(el('pdf-page', {}, [], { size, orientation }));
    return [width, height];
  }

  function expectSize(size: unknown, width: number, height: number, orientation?: string): void {
    const [w, h] = sizeOf(size, orientation);
    expect(w).toBeCloseTo(width, 9);
    expect(h).toBeCloseTo(height, 9);
  }

  it.each([
    [['210mm', '297mm'], (210 * 72) / 25.4, (297 * 72) / 25.4],
    [['21cm', '29.7cm'], (21 * 72) / 2.54, (29.7 * 72) / 2.54],
    [['8.5in', '11in'], 612, 792],
    [['300px', '400pt'], 300, 400],
    [['300', ' 400 '], 300, 400],
    [[300, '4in'], 300, 288],
    [['10MM', '1IN'], (10 * 72) / 25.4, 72],
  ])('takes a [width, height] size with units: %j', (size, width, height) => {
    expectSize(size, width, height);
  });

  it('takes one number or numeric string as a square page', () => {
    expectSize(400, 400, 400);
    expectSize('400', 400, 400);
    expectSize('1.5e2', 150, 150);
  });

  it('takes the CSS @page string forms', () => {
    expectSize('210mm 297mm', (210 * 72) / 25.4, (297 * 72) / 25.4);
    expectSize('  4in\t5in ', 288, 360);
    expectSize('10cm', (10 * 72) / 2.54, (10 * 72) / 2.54);
  });

  it('paginates on a size given in lengths', () => {
    const units = Array.from({ length: 3 }, () => el('pdf-view', { height: '60' }));
    const pages = paginate(page(units, {}, { size: '100mm 50mm' }));
    expect(pages).toHaveLength(2);
    for (const laid of pages) {
      expect(laid.width).toBeCloseTo((100 * 72) / 25.4, 9);
      expect(laid.height).toBeCloseTo((50 * 72) / 25.4, 9);
    }
    expect(pages.map((laid) => laid.placed.map((placed) => placed.y))).toEqual([[0, 60], [0]]);
  });

  it('still takes a name before a length', () => {
    expect(sizeOf('A4')).toEqual([595.28, A4_HEIGHT]);
  });

  it('always swaps the sides for landscape, whatever their order', () => {
    expectSize(['210mm', '297mm'], (297 * 72) / 25.4, (210 * 72) / 25.4, 'landscape');
    expectSize('297mm 210mm', (210 * 72) / 25.4, (297 * 72) / 25.4, 'landscape');
    expectSize(400, 400, 400, 'landscape');
  });

  it.each([
    ['50%'],
    [['50%', '100']],
    ['2em'],
    [['10em', '10em']],
    ['auto'],
    [['auto', '400']],
    [['10vw', '400']],
    ['10furlongs'],
    [0],
    ['0'],
    [-400],
    ['-10mm'],
    [['100', 0]],
    [Infinity],
    [[Infinity, 400]],
    [NaN],
    ['1e400'],
    ['1e308in'],
    [''],
    ['   '],
    ['1in 2in 3in'],
    [[100, 200, 300]],
    [[100]],
    [[]],
    [true],
    [{}],
  ])('rejects %j as a page size', (size) => {
    expect(() => sizeOf(size)).toThrow(/^ngpdf: unknown page size ".*" on pdf-page$/);
  });

  // Millimetres × 72 / 25.4, rounded to 2 decimals like A4; inches × 72.
  it.each([
    ['A0', 2383.94, 3370.39],
    ['A6', 297.64, 419.53],
    ['A10', 73.7, 104.88],
    ['B5', 498.9, 708.66],
    ['C4', 649.13, 918.43],
    ['2A0', 3370.39, 4767.87],
    ['4A0', 4767.87, 6740.79],
    ['RA4', 609.45, 864.57],
    ['SRA3', 907.09, 1275.59],
    ['JIS-B5', 515.91, 728.5],
    ['JIS-B10', 90.71, 127.56],
    ['Executive', 522, 756],
    ['Folio', 612, 936],
    ['Tabloid', 792, 1224],
    ['Ledger', 792, 1224],
    ['ID1', 153.01, 242.65],
  ])('takes the %s paper size', (size, width, height) => {
    expect(pageSize(el('pdf-page', {}, [], { size }))).toEqual({ width, height });
  });

  it('turns Ledger to its traditional landscape form', () => {
    const ledger = el('pdf-page', {}, [], { size: 'Ledger', orientation: 'landscape' });
    expect(pageSize(ledger)).toEqual({ width: 1224, height: 792 });
  });

  it('matches size names in any case', () => {
    for (const size of ['a4', 'letter', 'jis-b5', 'Sra3', 'tabloid']) {
      const upper = pageSize(el('pdf-page', {}, [], { size: size.toUpperCase() }));
      expect(pageSize(el('pdf-page', {}, [], { size }))).toEqual(upper);
    }
    expect(pageSize(el('pdf-page', {}, [], { size: 'a4' }))).toEqual({
      width: 595.28,
      height: A4_HEIGHT,
    });
  });

  it('has every size of each series', () => {
    const names = [
      ...['A', 'B', 'C', 'JIS-B'].flatMap((series) =>
        Array.from({ length: 11 }, (_, n) => `${series}${String(n)}`),
      ),
      ...['0', '1', '2', '3', '4'].flatMap((n) => [`RA${n}`, `SRA${n}`]),
      '2A0',
      '4A0',
      'Letter',
      'Legal',
    ];
    for (const size of names) {
      const { width, height } = pageSize(el('pdf-page', {}, [], { size }));
      expect(width, size).toBeLessThan(height);
    }
  });

  it('rejects an unknown or empty page size', () => {
    expect(() => pageSize(el('pdf-page', {}, [], { size: 'B11' }))).toThrow(
      'ngpdf: unknown page size "B11" on pdf-page',
    );
    expect(() => pageSize(el('pdf-page', {}, [], { size: 'JIS-B11' }))).toThrow(
      'ngpdf: unknown page size "JIS-B11" on pdf-page',
    );
    expect(() => pageSize(el('pdf-page', {}, [], { size: 'jisb5' }))).toThrow(
      'ngpdf: unknown page size "jisb5" on pdf-page',
    );
    expect(() => pageSize(el('pdf-page', {}, [], { size: 'constructor' }))).toThrow(
      'ngpdf: unknown page size "constructor" on pdf-page',
    );
    expect(() => pageSize(el('pdf-page', {}, [], { size: [0, 400] }))).toThrow(
      'ngpdf: unknown page size "[0,400]" on pdf-page',
    );
  });

  it('resolves percent padding against the page width and insets by the border', () => {
    const unit = el('pdf-view', { height: '20' });
    const placed = paginate(page([unit], { padding: '10%', 'border-width': '2' }))[0]!.placed[0]!;
    expect(placed.x).toBeCloseTo(59.528 + 2, 6);
    expect(placed.y).toBeCloseTo(59.528 + 2, 6);
    expect(placed.box.w).toBeCloseTo(595.28 - 2 * 61.528, 3);
  });

  it('uses no padding when the page sets none', () => {
    const placed = paginate(page([el('pdf-view', { height: '20' })], {}))[0]!.placed[0]!;
    expect([placed.x, placed.y]).toEqual([0, 0]);
  });
});

describe('paginatePage: units that fill the page exactly', () => {
  function views(count: number, height: number): PdfNode[] {
    return Array.from({ length: count }, () => el('pdf-view', { height: String(height) }));
  }

  // Yoga lays out in float32: these bottoms come back a few 1e-5pt below the content bottom.
  it.each([
    ['2 x 384.945 on A4', views(2, 384.945)],
    ['3 x 256.63 on A4', views(3, 256.63)],
  ])('keeps %s on one sheet', (_, units) => {
    const pages = paginate(page(units));
    expect(pages).toHaveLength(1);
    expect(pages[0]!.placed).toHaveLength(units.length);
  });

  it('keeps units that fill a custom page size on one sheet', () => {
    expect(paginate(page(views(3, 11.1), {}, { size: [200, 33.3] }))).toHaveLength(1);
    expect(paginate(page(views(30, 25.4), {}, { size: [200, 762] }))).toHaveLength(1);
  });

  // The rounding grows with the page height and the number of boxes: these end over 0.001pt past.
  it.each([
    ['13 units on a 14340pt page', views(13, 14340 / 13), [200, 14340]],
    ['48 units on a 4250.55pt page', views(48, 4250.55 / 48), [200, 4250.55]],
    ['197 units on A4', views(197, 769.89 / 197), 'A4'],
  ])('keeps %s on one sheet', (_, units, size) => {
    const style = size === 'A4' ? undefined : {};
    expect(paginate(page(units, style, { size }))).toHaveLength(1);
  });

  it('still moves a unit 0.01pt too tall to the next sheet', () => {
    const tooTall = [...views(1, 384.945), ...views(1, 384.955)];
    expect(paginate(page(tooTall)).map((laid) => laid.placed.length)).toEqual([1, 1]);
    const rows = [...views(2, 11.1), ...views(1, 11.11)];
    const sheets = paginate(page(rows, {}, { size: [200, 33.3] }));
    expect(sheets.map((laid) => laid.placed.length)).toEqual([2, 1]);
    // A3's content area is 1118.55pt with padding 36.
    const a3 = page([...views(1, 559.275), ...views(1, 559.285)], undefined, { size: 'A3' });
    expect(paginate(a3).map((laid) => laid.placed.length)).toEqual([1, 1]);
  });

  it('moves a unit that is visibly too tall on a tall page', () => {
    const units = [...views(6, 2000), ...views(1, 2340.5)];
    const sheets = paginate(page(units, {}, { size: [200, 14340] }));
    expect(sheets.map((laid) => laid.placed.length)).toEqual([6, 1]);
  });
});

describe('paginatePage: text split across pages', () => {
  // Without a page number, the content area is 769.89pt: 76 lines of 10pt and 9.89pt left over.
  const AREA = A4_HEIGHT - 2 * PADDING;
  const LINE = 10;

  /** A text of `lines` lines, one word per line, each 10pt high. */
  function paragraph(lines: number, style: Record<string, string> = {}): PdfNode {
    const words = Array.from({ length: lines }, (_, i) => `w${String(i)}`).join(' ');
    const node = el('pdf-text', { width: '25', 'font-size': '10', 'line-height': '1', ...style });
    const run = createNode('text', '', words);
    run.parent = node;
    node.children.push(run);
    return node;
  }

  /** A view that leaves `room` points of the content area below it. */
  const filler = (room: number): PdfNode => el('pdf-view', { height: String(AREA - room) });

  const textPieces = (laid: PageLayout): PlacedBox[] =>
    laid.placed.filter((placed) => placed.box.node.tag === 'pdf-text');
  const linesOn = (laid: PageLayout): string[] =>
    textPieces(laid).flatMap((placed) => placed.box.text?.lines.map((line) => line.text) ?? []);

  it('breaks a paragraph between lines, filling the page before the break', () => {
    const pages = paginate(page([filler(35), paragraph(10)]));
    expect(pages).toHaveLength(2);
    expect(linesOn(pages[0]!)).toEqual(['w0', 'w1', 'w2']);
    expect(linesOn(pages[1]!)).toEqual(['w3', 'w4', 'w5', 'w6', 'w7', 'w8', 'w9']);
    expect(textPieces(pages[1]!)[0]!.y).toBeCloseTo(CONTENT_TOP, 3);
    const pieces = textPieces(pages[0]!);
    expect(pieces[0]!.y).toBeCloseTo(CONTENT_TOP + AREA - 35, 3);
    expect(bottom(pieces.at(-1)!)).toBeCloseTo(CONTENT_TOP + AREA - 5, 3);
  });

  it('keeps a text with overflow: hidden whole, with its padding, so one clip covers it', () => {
    const text = paragraph(10, { overflow: 'hidden', padding: '4' });
    const fits = paginate(page([text]));
    expect(textPieces(fits[0]!)).toHaveLength(1);
    expect(textPieces(fits[0]!)[0]!.box.padding.top).toBe(4);
    const first = filler(35);
    const moved = paginate(page([first, paragraph(10, { overflow: 'hidden', padding: '4' })]));
    expect(moved.map((laid) => textPieces(laid).length)).toEqual([0, 1]);
  });

  it('cuts a text with overflow: hidden taller than a page at the bottom, with a warning', () => {
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(page([paragraph(100, { overflow: 'hidden' })]), warn);
    expect(pages).toHaveLength(1);
    expect(textPieces(pages[0]!)).toHaveLength(1);
    expect(textPieces(pages[0]!)[0]!.clipBottom).toBeCloseTo(CONTENT_TOP + AREA, 3);
    expect(warn).toHaveBeenCalledWith(
      'ngpdf: pdf-text is taller than a page and is cut at the bottom',
    );
  });

  it('splits a text cut by max-lines between its kept lines only', () => {
    const pages = paginate(page([filler(35), paragraph(10, { 'max-lines': '6' })]));
    expect(pages).toHaveLength(2);
    expect(linesOn(pages[0]!)).toEqual(['w0', 'w1', 'w2']);
    expect(linesOn(pages[1]!)).toEqual(['w3', 'w4', 'w5…']);
  });

  it('leaves at least orphans lines at the bottom of a page', () => {
    const pages = paginate(page([filler(15), paragraph(10)]));
    expect(linesOn(pages[0]!)).toEqual([]);
    expect(linesOn(pages[1]!)).toHaveLength(10);
    const three = paginate(page([filler(25), paragraph(10, { orphans: '3' })]));
    expect(linesOn(three[0]!)).toEqual([]);
  });

  it('carries at least widows lines to the next page', () => {
    const pages = paginate(page([filler(45), paragraph(5)]));
    expect(linesOn(pages[0]!)).toEqual(['w0', 'w1', 'w2']);
    expect(linesOn(pages[1]!)).toEqual(['w3', 'w4']);
    const three = paginate(page([filler(45), paragraph(5, { widows: '3' })]));
    expect(linesOn(three[0]!)).toEqual(['w0', 'w1']);
  });

  it('moves a text with fewer than orphans + widows lines whole', () => {
    const pages = paginate(page([filler(25), paragraph(3)]));
    expect(linesOn(pages[0]!)).toEqual([]);
    expect(linesOn(pages[1]!)).toEqual(['w0', 'w1', 'w2']);
  });

  it('keeps a text whole with break-inside: avoid, a fixed height, or inside a row', () => {
    for (const text of [
      paragraph(10, { 'break-inside': 'avoid' }),
      paragraph(10, { height: '100' }),
      paragraph(10, { 'max-height': '200' }),
    ]) {
      const pages = paginate(page([filler(35), text]));
      expect(linesOn(pages[0]!)).toEqual([]);
      expect(linesOn(pages[1]!)).toHaveLength(10);
    }
    const inRow = el('pdf-view', { 'flex-direction': 'row' }, [paragraph(10)]);
    const pages = paginate(page([filler(35), inRow]));
    expect(pages[0]!.placed.map((placed) => placed.box.node.tag)).toEqual(['pdf-view']);
  });

  it('flows a text longer than a page over several pages without a warning', () => {
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(page([paragraph(200)]), warn);
    expect(pages.map((laid) => linesOn(laid).length)).toEqual([76, 76, 48]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('draws a text that fits exactly where it was laid out', () => {
    const pages = paginate(page([filler(200), paragraph(10)]));
    expect(pages).toHaveLength(1);
    const pieces = textPieces(pages[0]!);
    expect(pieces[0]!.y).toBeCloseTo(CONTENT_TOP + AREA - 200, 3);
    const ys = pieces.flatMap((placed) =>
      (placed.box.text?.lines ?? []).map((line) => placed.y + line.y),
    );
    ys.forEach((y, i) => {
      expect(y).toBeCloseTo(ys[0]! + i * LINE, 3);
    });
  });

  it('keeps padding and border with the first and last lines and slices the background', () => {
    const boxed = { padding: '4', 'border-top': '1 solid black', 'background-color': '#eee' };
    const pages = paginate(page([filler(47), paragraph(10, boxed)]));
    // 47pt of room: 1pt border, 4pt padding and 4 lines.
    expect(linesOn(pages[0]!)).toEqual(['w0', 'w1', 'w2', 'w3']);
    expect(textPieces(pages[0]!)[0]!.y).toBeCloseTo(CONTENT_TOP + AREA - 47 + 5, 3);
    expect(textPieces(pages[1]!)[0]!.y).toBeCloseTo(CONTENT_TOP, 3);
    const backgrounds = pages.map((laid) =>
      laid.decorations.filter((placed) => placed.box.node.tag === 'pdf-text'),
    );
    expect(backgrounds[0]).toHaveLength(1);
    expect(backgrounds[0]![0]).toMatchObject({ sliceTop: false, sliceBottom: true });
    expect(backgrounds[1]![0]).toMatchObject({ sliceTop: true, sliceBottom: false });
    expect(backgrounds[1]![0]!.box.h).toBeCloseTo(6 * LINE + 4, 3);
    // The pieces draw only text: the background and border belong to the sliced decoration.
    for (const piece of [...textPieces(pages[0]!), ...textPieces(pages[1]!)]) {
      expect(piece.box.style.backgroundColor).toBeNull();
      expect(piece.box.style.borderWidth.top).toBe(0);
    }
  });

  /** A text with one line per height: a one-letter pdf-span per line, too wide to share one. */
  function tallLines(heights: readonly number[], style: Record<string, string> = {}): PdfNode {
    const node = el('pdf-text', { width: '5', 'font-size': '10', 'line-height': '1', ...style });
    heights.forEach((height, i) => {
      if (i > 0) {
        const space = createNode('text', '', ' ');
        space.parent = node;
        node.children.push(space);
      }
      const letter = createNode('text', '', String.fromCharCode(97 + i));
      node.children.push(el('pdf-span', { 'font-size': String(height) }, [letter]));
      node.children.at(-1)!.parent = node;
    });
    return node;
  }

  const lineCounts = (pages: PageLayout[]): number[] => pages.map((laid) => linesOn(laid).length);
  const letters = (count: number): string[] =>
    Array.from({ length: count }, (_, i) => String.fromCharCode(97 + i));

  it('lays out one line per height in the tall-line texts below', () => {
    const heights = [10, 10, 390, 350, 400, 200, 200];
    const pages = paginate(page([tallLines(heights, { 'break-inside': 'avoid' })]));
    const lines = pages.flatMap((laid) => textPieces(laid)).flatMap((p) => p.box.text!.lines);
    expect(lines.map((line) => line.text)).toEqual(letters(7));
    expect(lines.map((line) => line.height)).toEqual(heights);
  });

  it('gives lines back to an earlier page so a middle page keeps orphans and widows', () => {
    const heights = [10, 10, 390, 350, 400, 200, 200];
    const pages = paginate(page([tallLines(heights)]));
    // Placing lines greedily would give 4, 1 and 2 lines.
    expect(lineCounts(pages)).toEqual([3, 2, 2]);
    expect(pages.flatMap(linesOn)).toEqual(letters(7));
  });

  it('keeps the larger of orphans and widows on a middle page with other limits', () => {
    const heights = [10, 10, 10, 500, 150, 300, 300, 300];
    const pages = paginate(page([tallLines(heights, { orphans: '3', widows: '1' })]));
    // Greedily: 5, 2 and 1 lines, with only 2 on the middle page.
    expect(lineCounts(pages)).toEqual([4, 3, 1]);
    expect(pages.flatMap(linesOn)).toEqual(letters(8));
  });

  it('moves a text to the next page when no break on this one keeps the limits', () => {
    const heights = [10, 10, 390, 350, 400, 200, 200];
    const pages = paginate(page([filler(400), tallLines(heights)]));
    // Only the first two lines fit under the filler, and no split of the rest keeps 2 lines a page.
    expect(lineCounts(pages)).toEqual([0, 3, 2, 2]);
    expect(pages.flatMap(linesOn)).toEqual(letters(7));
  });

  it('counts the bottom padding of a wrapper that closes with the text', () => {
    const heights = [10, 10, 300, 300, 300, 100, 100];
    const wrapper = el('pdf-view', { 'padding-bottom': '300' }, [tallLines(heights)]);
    const pages = paginate(page([wrapper]));
    // Without the padding the last two groups would share a page: 4 and 3 lines.
    expect(lineCounts(pages)).toEqual([3, 2, 2]);
    expect(pages.flatMap(linesOn)).toEqual(letters(7));
    for (const laid of pages) {
      for (const placed of textPieces(laid))
        expect(bottom(placed)).toBeLessThanOrEqual(CONTENT_BOTTOM);
    }
    // The padding under the last piece still fits on the last page.
    const last = textPieces(pages.at(-1)!).at(-1)!;
    expect(bottom(last) + 300).toBeLessThanOrEqual(CONTENT_BOTTOM + 1e-6);
  });

  it('counts the top padding of a wrapper that opens with a text moved to a new page', () => {
    const heights = [10, 10, 300, 300, 300, 100, 100];
    const wrapper = el('pdf-view', { 'padding-top': '200' }, [tallLines(heights)]);
    const pages = paginate(page([filler(10), wrapper]));
    // Without the padding the new page would take 4 lines and overflow by it.
    expect(lineCounts(pages)).toEqual([0, 3, 2, 2]);
    expect(pages.flatMap(linesOn)).toEqual(letters(7));
    // The first piece sits under the padding at the top of its new page.
    expect(textPieces(pages[1]!)[0]!.y).toBeCloseTo(CONTENT_TOP + 200, 6);
    for (const laid of pages) {
      for (const placed of textPieces(laid))
        expect(bottom(placed)).toBeLessThanOrEqual(CONTENT_BOTTOM);
    }
  });

  it('places a text under a repeated table header greedily, line by line', () => {
    const heights = [10, 10, 390, 350, 400, 200, 200];
    const pages = paginate(
      page([el('pdf-table', {}, [row(20, true), tallLines(heights)], { columns: ['1fr'] })]),
    );
    // Each page loses 20pt to the header, so the middle pages get one line each.
    expect(lineCounts(pages)).toEqual([3, 1, 1, 2]);
    expect(pages.flatMap(linesOn)).toEqual(letters(7));
    for (const laid of pages) {
      expect(laid.placed.filter((placed) => isHeader(placed.box.node))).toHaveLength(1);
    }
  });

  it('falls back to greedy placement when no break meets the limits', () => {
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(page([tallLines([10, 10, 700, 700, 700, 10, 10])]), warn);
    expect(lineCounts(pages)).toEqual([3, 1, 3]);
    expect(pages.flatMap(linesOn)).toEqual(letters(7));
    expect(warn).not.toHaveBeenCalled();
  });

  it('breaks after the last line of a split text with breakAfter, not between its lines', () => {
    const text = paragraph(10);
    text.owner = { pdfProps: () => ({ breakAfter: true }) };
    const next = el('pdf-view', { height: '20' });
    const pages = paginate(page([text, next]));
    expect(pages).toHaveLength(2);
    expect(linesOn(pages[0]!)).toHaveLength(10);
    expect(pages[1]!.placed.map((p) => p.box.node)).toEqual([next]);
  });

  it('starts a new page before a split text with breakBefore', () => {
    const text = paragraph(10);
    text.owner = { pdfProps: () => ({ breakBefore: true }) };
    const pages = paginate(page([el('pdf-view', { height: '10' }), text]));
    expect(linesOn(pages[0]!)).toEqual([]);
    expect(linesOn(pages[1]!)).toHaveLength(10);
  });
});

describe('paginatePage: fixed views', () => {
  const fixed = (where: 'top' | 'bottom', height: number, style: Record<string, string> = {}) =>
    el('pdf-view', { height: String(height), ...style }, [], { fixed: where });
  const block = (height: number): PdfNode => el('pdf-view', { height: String(height) });
  const fixedOn = (laid: PageLayout): PlacedBox[] =>
    laid.placed.filter((placed) => placed.box.node.owner?.pdfProps()['fixed'] !== undefined);
  const flowOn = (laid: PageLayout): PlacedBox[] =>
    laid.placed.filter((placed) => placed.box.node.owner?.pdfProps()['fixed'] === undefined);
  const AREA = A4_HEIGHT - 2 * PADDING;

  it('draws top and bottom views on every sheet and keeps the flow between them', () => {
    const blocks = Array.from({ length: 10 }, () => block(100));
    const pages = paginate(page([fixed('top', 40), ...blocks, fixed('bottom', 30)]));
    // 769.89 - 40 - 30 leaves room for six 100pt blocks a sheet.
    expect(pages.map((laid) => flowOn(laid).length)).toEqual([6, 4]);
    for (const laid of pages) {
      const [top, bottomView] = fixedOn(laid);
      expect(top!.y).toBeCloseTo(CONTENT_TOP, 3);
      expect(bottom(bottomView!)).toBeCloseTo(CONTENT_TOP + AREA, 3);
      expect(flowOn(laid)[0]!.y).toBeCloseTo(CONTENT_TOP + 40, 3);
    }
  });

  it('stacks several fixed views in template order with their margins', () => {
    const pages = paginate(
      page([
        fixed('top', 20),
        fixed('top', 10, { 'margin-top': '5', 'margin-bottom': '8' }),
        block(10),
        fixed('bottom', 12, { 'margin-top': '4' }),
        fixed('bottom', 6, { 'margin-bottom': '3' }),
      ]),
    );
    const [first, second, third, fourth] = fixedOn(pages[0]!);
    expect(first!.y).toBeCloseTo(CONTENT_TOP, 3);
    expect(second!.y).toBeCloseTo(CONTENT_TOP + 20 + 5, 3);
    expect(flowOn(pages[0]!)[0]!.y).toBeCloseTo(CONTENT_TOP + 20 + 5 + 10 + 8, 3);
    expect(bottom(fourth!)).toBeCloseTo(CONTENT_TOP + AREA - 3, 3);
    expect(bottom(third!)).toBeCloseTo(fourth!.y, 3);
  });

  it('puts bottom views above the page number', () => {
    const pages = paginate(page([block(10), fixed('bottom', 20), pageNumber()]));
    const [footer] = fixedOn(pages[0]!);
    expect(bottom(footer!)).toBeCloseTo(CONTENT_BOTTOM, 3);
    expect(pages[0]!.pageNumber?.y).toBeCloseTo(CONTENT_BOTTOM, 3);
  });

  it('ignores page breaks on fixed views and the page number, which are out of the flow', () => {
    const breaks = { 'break-before': 'page', 'break-after': 'page' };
    const pages = paginate(
      page([
        block(10),
        fixed('top', 20, breaks),
        block(10),
        fixed('bottom', 20, breaks),
        block(10),
        pageNumber({ height: String(NUMBER_HEIGHT), ...breaks }),
        block(10),
      ]),
    );
    expect(pages.map((laid) => flowOn(laid).length)).toEqual([4]);
  });

  it('ignores the break inputs on a fixed view and breaks inside its content', () => {
    const breaks = { 'break-before': 'page', 'break-after': 'page' };
    const header = el('pdf-view', { height: '20' }, [el('pdf-view', { height: '10', ...breaks })], {
      fixed: 'top',
      breakBefore: true,
      breakAfter: true,
    });
    const pages = paginate(page([block(10), header, block(10), block(10)]));
    expect(pages).toHaveLength(1);
  });

  it('throws when fixed views leave no room for content', () => {
    expect(() => paginate(page([fixed('top', 400), fixed('bottom', 400), block(10)]))).toThrow(
      'ngpdf: fixed views leave no room for content on pdf-page',
    );
  });

  it('lays out a fixed view below the page in the flow, with a warning', () => {
    const warn = vi.fn<(message: string) => void>();
    const inner = fixed('top', 10);
    const pages = paginate(page([el('pdf-view', {}, [block(10), inner])]), warn);
    expect(pages[0]!.placed.map((placed) => placed.box)).toContainEqual(
      expect.objectContaining({ node: inner }),
    );
    expect(warn).toHaveBeenCalledWith('ngpdf: a fixed pdf-view must be a direct child of pdf-page');
  });
});

describe('paginatePage: auto margins', () => {
  const CONTENT_WIDTH = 595.28 - 2 * PADDING;
  const nodes = (laid: PageLayout): PdfNode[] => laid.placed.map((placed) => placed.box.node);
  const placedOf = (pages: PageLayout[], node: PdfNode): PlacedBox | undefined =>
    pages.flatMap((laid) => laid.placed).find((placed) => placed.box.node === node);

  it('centres a page child with a set width under margin: 0 auto', () => {
    const box = el('pdf-view', { width: '100', height: '10', margin: '0 auto' });
    const placed = placedOf(paginate(page([box])), box);
    expect(placed!.x).toBeCloseTo(PADDING + (CONTENT_WIDTH - 100) / 2, 3);
  });

  it('pushes the last item of a row to the end with margin-left: auto', () => {
    const last = el('pdf-view', { width: '40', height: '10', 'margin-left': 'auto' });
    const line = el('pdf-view', { 'flex-direction': 'row' }, [
      el('pdf-view', { width: '30', height: '10' }),
      last,
    ]);
    const pages = paginate(page([line]));
    const box = placedOf(pages, line)!.box.children[1]!;
    expect(box.node).toBe(last);
    expect(box.x).toBeCloseTo(CONTENT_WIDTH - 40, 3);
  });

  it('keeps the position Yoga gave a margin-top: auto box in a column split across pages', () => {
    // On the unsplit layout the box sits 1980pt down the 2000pt column, so it paginates like a
    // box with a fixed margin-top of 1970: no free space is shared out again per sheet.
    const sheetsWith = (margin: string): { sheets: number; sheet: number; y: number } => {
      const pushed = el('pdf-view', { height: '20', 'margin-top': margin });
      const column = el('pdf-view', { height: '2000' }, [el('pdf-view', { height: '10' }), pushed]);
      const pages = paginate(page([column]));
      const sheet = pages.findIndex((laid) => nodes(laid).includes(pushed));
      const placed = placedOf(pages, pushed);
      return { sheets: pages.length, sheet, y: placed!.y };
    };
    expect(sheetsWith('auto')).toEqual(sheetsWith('1970'));
    const short = el('pdf-view', { height: '20', 'margin-top': 'auto' });
    const pages = paginate(page([el('pdf-view', { height: '300' }, [short])]));
    expect(placedOf(pages, short)!.y).toBeCloseTo(CONTENT_TOP + 280, 3);
  });

  it('centres a fixed view with a set width under margin: 0 auto', () => {
    const header = el('pdf-view', { width: '200', height: '20', margin: '0 auto' }, [], {
      fixed: 'top',
    });
    const placed = placedOf(paginate(page([header, el('pdf-view', { height: '10' })])), header);
    expect(placed!.box.w).toBeCloseTo(200, 3);
    expect(placed!.x).toBeCloseTo(PADDING + (CONTENT_WIDTH - 200) / 2, 3);
  });

  it('pushes a fixed view to the right with margin-left: auto, after a fixed right margin', () => {
    const footer = el(
      'pdf-view',
      { width: '25%', height: '20', 'margin-left': 'auto', 'margin-right': '10' },
      [],
      { fixed: 'bottom' },
    );
    const placed = placedOf(paginate(page([el('pdf-view', { height: '10' }), footer])), footer);
    expect(placed!.box.w).toBeCloseTo(CONTENT_WIDTH / 4, 3);
    expect(placed!.x).toBeCloseTo(PADDING + CONTENT_WIDTH - 10 - CONTENT_WIDTH / 4, 3);
  });

  it('counts margin-top and margin-bottom: auto on a fixed view as 0', () => {
    const header = el('pdf-view', { height: '20', margin: 'auto' }, [], { fixed: 'top' });
    const flow = el('pdf-view', { height: '10' });
    const pages = paginate(page([header, flow]));
    expect(placedOf(pages, header)!.y).toBeCloseTo(CONTENT_TOP, 3);
    expect(placedOf(pages, flow)!.y).toBeCloseTo(CONTENT_TOP + 20, 3);
  });
});

describe('paginatePage: position', () => {
  // No page number: the content runs down to the bottom padding.
  const BOTTOM = A4_HEIGHT - PADDING;
  const AREA = BOTTOM - CONTENT_TOP;
  const RIGHT = 595.28 - PADDING;
  const filler = (room: number): PdfNode => el('pdf-view', { height: String(AREA - room) });
  const block = (style: Record<string, string> = {}): PdfNode =>
    el('pdf-view', { height: '20', ...style });
  const badge = (style: Record<string, string> = {}): PdfNode =>
    el('pdf-view', { position: 'absolute', width: '40', height: '10', ...style });
  const nodesOn = (pages: PageLayout[]): PdfNode[][] =>
    pages.map((laid) => laid.placed.map((p) => p.box.node));
  const placedOf = (pages: PageLayout[], node: PdfNode): PlacedBox => {
    const found = pages.flatMap((laid) => laid.placed).find((p) => p.box.node === node);
    if (!found) throw new Error('not placed');
    return found;
  };

  it('never makes an absolute box a unit, and places it after the units of its sheet', () => {
    const [a, b] = [block(), block()];
    const stamp = badge({ top: '0', right: '0' });
    const pages = paginate(page([a, stamp, b]));
    expect(nodesOn(pages)).toEqual([[a, b, stamp]]);
    expect(placedOf(pages, b).y).toBeCloseTo(CONTENT_TOP + 20, 6);
    // Yoga computes in float32.
    expect(placedOf(pages, stamp).x).toBeCloseTo(RIGHT - 40, 3);
    expect(placedOf(pages, stamp).y).toBeCloseTo(CONTENT_TOP, 6);
    expect(placedOf(pages, stamp).clipBottom).toBeUndefined();
  });

  it.each([
    ['a row view', { position: 'relative', 'flex-direction': 'row' }],
    ['a clipped view', { position: 'relative', overflow: 'hidden' }],
    ['a transformed view', { transform: 'rotate(5deg)' }],
  ])('draws an absolute box with its containing block when that is %s', (_, style) => {
    const first = filler(15);
    const stamp = badge({ top: '0', right: '0' });
    const card = el('pdf-view', style, [block(), block(), stamp]);
    const pages = paginate(page([first, card]));
    expect(nodesOn(pages)).toEqual([[first], [card]]);
    expect(placedOf(pages, card).box.children.map((child) => child.node)).toContain(stamp);
  });

  it('puts an absolute box of a split containing block on the sheet where its top lands', () => {
    const blocks = Array.from({ length: 60 }, () => block());
    const stamp = badge({ top: '900', left: '0' });
    const pages = paginate(page([el('pdf-view', { position: 'relative' }, [...blocks, stamp])]));
    const sheet = pages.findIndex((laid) => laid.placed.some((p) => p.box.node === stamp));
    expect(sheet).toBe(1);
    expect(nodesOn(pages)[1]!.at(-1)).toBe(stamp);
    // Flow y 900 is the top of block 45: the badge moves with it.
    expect(nodesOn(pages)[1]).toContain(blocks[45]);
    expect(placedOf(pages, stamp)).toMatchObject({ x: PADDING, y: placedOf(pages, blocks[45]!).y });
  });

  it('takes an absolute box out of a unit when its containing block is outside it', () => {
    const first = filler(10);
    const stamp = badge({ top: '0', left: '0' });
    const rowView = el('pdf-view', { 'flex-direction': 'row' }, [block(), stamp]);
    const pages = paginate(page([first, rowView]));
    expect(nodesOn(pages)).toEqual([[first, stamp], [rowView]]);
    expect(placedOf(pages, stamp).y).toBeCloseTo(CONTENT_TOP, 6);
    expect(placedOf(pages, rowView).box.children).toHaveLength(1);
  });

  it('takes an absolute box out of a static clipped view, as CSS does not clip it', () => {
    const stamp = badge({ top: '0', left: '0' });
    const clipped = el('pdf-view', { overflow: 'hidden', 'margin-top': '50' }, [
      el('pdf-view', {}, [block(), stamp]),
    ]);
    const pages = paginate(page([clipped]));
    expect(nodesOn(pages)).toEqual([[clipped, stamp]]);
    expect(placedOf(pages, clipped).box.children[0]!.children).toHaveLength(1);
    expect(placedOf(pages, stamp).y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('puts an absolute box whose top falls below a sheet on the next sheet', () => {
    const first = filler(10);
    const next = block({ 'margin-top': '20' });
    const stamp = badge({ top: String(AREA + 2), left: '0' });
    const pages = paginate(page([first, next, stamp]));
    expect(nodesOn(pages)).toEqual([[first], [next, stamp]]);
    expect(placedOf(pages, stamp).y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('starts a sheet for an absolute box whose top falls below the last unit', () => {
    const last = block();
    const stamp = badge({ top: String(AREA + 50), left: '0' });
    const pages = paginate(page([last, stamp]));
    expect(nodesOn(pages)).toEqual([[last], [stamp]]);
    expect(placedOf(pages, stamp).y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('keeps an absolute box whose top is just above the bottom of a tall page on its sheet', () => {
    // 0.05pt is under the page-fit slack of a 14340pt page, but the top is still on the sheet.
    const last = block();
    const stamp = badge({ top: '14339.95', left: '0', height: '0.04' });
    const pages = paginate(page([last, stamp], {}, { size: [200, 14340] }));
    expect(nodesOn(pages)).toEqual([[last, stamp]]);
  });

  it('puts absolute boxes with the same top below the last unit on one new sheet', () => {
    const last = block();
    const [first, second] = [badge({ top: '900' }), badge({ top: '900' })];
    const pages = paginate(page([last, first, second]));
    expect(nodesOn(pages)).toEqual([[last], [first, second]]);
    expect(placedOf(pages, first).y).toBeCloseTo(CONTENT_TOP, 6);
    expect(placedOf(pages, second).y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('moves absolute boxes below the last unit with the sheet the first one starts', () => {
    const last = block();
    const upper = badge({ top: '900' });
    const lower = badge({ top: '950' });
    // Template order is kept on the sheet, whatever the order of the tops.
    const pages = paginate(page([last, lower, upper]));
    expect(nodesOn(pages)).toEqual([[last], [lower, upper]]);
    expect(placedOf(pages, upper).y).toBeCloseTo(CONTENT_TOP, 6);
    expect(placedOf(pages, lower).y).toBeCloseTo(CONTENT_TOP + 50, 6);
  });

  it('starts one sheet per content height for absolute boxes a page apart', () => {
    const last = block();
    const upper = badge({ top: '900' });
    const lower = badge({ top: String(900 + AREA) });
    const pages = paginate(page([last, lower, upper]));
    expect(nodesOn(pages)).toEqual([[last], [upper], [lower]]);
    expect(placedOf(pages, upper).y).toBeCloseTo(CONTENT_TOP, 6);
    expect(placedOf(pages, lower).y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('starts a new sheet for an absolute box a page apart that float32 rounds short', () => {
    const last = block();
    // In float32 the lower top lands some 0.00005pt above one content height past the upper.
    const upper = badge({ top: '900.05' });
    const lower = badge({ top: String(900.05 + AREA) });
    const pages = paginate(page([last, upper, lower]));
    expect(nodesOn(pages)).toEqual([[last], [upper], [lower]]);
    expect(placedOf(pages, lower).y).toBeCloseTo(CONTENT_TOP, 3);
  });

  it('groups an absolute box taken out of a unit with the faded views it leaves', () => {
    const stamp = badge({ top: '0', left: '0' });
    const inner = el('pdf-view', { opacity: '0.4' }, [block(), stamp]);
    const faded = el('pdf-view', { opacity: '0.5', 'flex-direction': 'row' }, [inner]);
    const pages = paginate(page([faded]));
    expect(nodesOn(pages)).toEqual([[faded, stamp]]);
    expect(placedOf(pages, stamp).groups).toEqual([
      { node: faded, opacity: 0.5 },
      { node: inner, opacity: 0.4 },
    ]);
    // The unit's own opacity moves to its group, so it is not applied twice.
    expect(placedOf(pages, faded).groups).toEqual([{ node: faded, opacity: 0.5 }]);
    expect(placedOf(pages, faded).box.style.opacity).toBe(1);
  });

  it('cuts an absolute box taller than what is left of its sheet, with a warning', () => {
    const warn = vi.fn<(message: string) => void>();
    const stamp = badge({ top: String(AREA - 10), height: '40' });
    const pages = paginate(page([block(), stamp]), warn);
    expect(pages).toHaveLength(1);
    expect(placedOf(pages, stamp)).toMatchObject({ clipBottom: BOTTOM });
    expect(placedOf(pages, stamp).y).toBeCloseTo(BOTTOM - 10, 3);
    expect(warn).toHaveBeenCalledWith(
      'ngpdf: pdf-view is taller than a page and is cut at the bottom',
    );
  });

  it('places absolute boxes on the first sheet of a page with no units', () => {
    const stamp = badge({ bottom: '0', right: '0' });
    const pages = paginate(page([stamp]));
    expect(nodesOn(pages)).toEqual([[stamp]]);
    expect(placedOf(pages, stamp).x).toBeCloseTo(RIGHT - 40, 3);
    expect(placedOf(pages, stamp).y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('makes a column view of absolute boxes only one unit', () => {
    const inner = badge({ top: '0' });
    const holder = el('pdf-view', { position: 'relative', height: '30' }, [inner]);
    const pages = paginate(page([holder]));
    expect(nodesOn(pages)).toEqual([[holder]]);
    expect(placedOf(pages, holder).box.children[0]!.node).toBe(inner);
  });

  it('draws an absolute box in a fixed view with the view on every sheet', () => {
    const stamp = badge({ top: '0', right: '0' });
    const header = el('pdf-view', { height: '20' }, [stamp], { fixed: 'top' });
    const pages = paginate(page([header, ...Array.from({ length: 60 }, () => block())]));
    expect(pages.length).toBeGreaterThan(1);
    for (const laid of pages) {
      expect(laid.placed[0]!.box.node).toBe(header);
      expect(laid.placed[0]!.box.children[0]!.node).toBe(stamp);
      expect(laid.placed[0]!.box.children[0]!.x).toBeCloseTo(RIGHT - PADDING - 40, 3);
      expect(laid.placed.some((p) => p.box.node === stamp)).toBe(false);
    }
  });

  it('keeps a relative box where the flow puts it, even at the top of a sheet', () => {
    const first = filler(10);
    const moved = block({ position: 'relative', top: '30' });
    const next = block();
    const pages = paginate(page([first, moved, next]));
    expect(nodesOn(pages)).toEqual([[first], [moved, next]]);
    expect(placedOf(pages, moved).y).toBeCloseTo(CONTENT_TOP, 6);
    expect(placedOf(pages, next).y).toBeCloseTo(CONTENT_TOP + 20, 6);
  });

  it('moves the units and absolute boxes inside a relative split view by its offsets', () => {
    const [a, b] = [block(), block()];
    const stamp = badge({ top: '5', left: '0' });
    const view = el('pdf-view', { position: 'relative', top: '30', 'background-color': '#eee' }, [
      a,
      b,
      stamp,
    ]);
    const pages = paginate(page([view]));
    expect(placedOf(pages, a).y).toBeCloseTo(CONTENT_TOP + 30, 6);
    expect(placedOf(pages, b).y).toBeCloseTo(CONTENT_TOP + 50, 6);
    expect(placedOf(pages, stamp).y).toBeCloseTo(CONTENT_TOP + 35, 6);
    // The view's own shift is applied when its background is drawn.
    expect(pages[0]!.decorations[0]).toMatchObject({ y: CONTENT_TOP });
    expect(pages[0]!.decorations[0]!.box.shift).toEqual({ x: 0, y: 30 });
  });

  it('groups an absolute box with the faded views above it', () => {
    const stamp = badge({ top: '0' });
    const view = el('pdf-view', { opacity: '0.5' }, [block(), stamp]);
    const pages = paginate(page([view]));
    expect(placedOf(pages, stamp).groups).toEqual([{ node: view, opacity: 0.5 }]);
  });

  it('puts the pieces and units of a faded wrapper in its group, outer first', () => {
    const unit = block();
    const inner = el('pdf-view', { opacity: '0.4', 'background-color': '#eee' }, [unit]);
    const view = el('pdf-view', { opacity: '0.5' }, [inner]);
    const pages = paginate(page([view], { padding: String(PADDING), opacity: '0.8' }));
    const groups = [
      { node: pages[0]!.placed[0]!.groups![0]!.node, opacity: 0.8 },
      { node: view, opacity: 0.5 },
      { node: inner, opacity: 0.4 },
    ];
    expect(groups[0]!.node.tag).toBe('pdf-page');
    expect(placedOf(pages, unit).groups).toEqual(groups);
    const [piece] = pages[0]!.decorations;
    expect(piece!.box.node).toBe(inner);
    expect(piece!.groups).toEqual(groups);
    expect(piece!.box.style.opacity).toBe(1);
  });

  it('ignores page breaks asked for by absolute boxes', () => {
    const inside = el('pdf-view', { 'flex-direction': 'row', position: 'relative' }, [
      block(),
      badge({ 'break-before': 'page', 'break-after': 'page' }),
    ]);
    const pages = paginate(page([block(), badge({ 'break-before': 'page' }), inside, block()]));
    expect(pages).toHaveLength(1);
  });
});

describe('paginatePage: table rows taller than a page', () => {
  // No page number: 769.89pt of content, 76 lines of 10pt.
  const AREA = A4_HEIGHT - 2 * PADDING;
  const BOTTOM = CONTENT_TOP + AREA;

  /** A text of `count` lines, one word per line, each `size` points high. */
  function lines(count: number, size = 10, prefix = 'a'): PdfNode {
    const words = Array.from({ length: count }, (_, i) => `${prefix}${String(i)}`).join(' ');
    const style = { width: String(2.5 * size), 'font-size': String(size), 'line-height': '1' };
    const node = el('pdf-text', style);
    const run = createNode('text', '', words);
    run.parent = node;
    node.children.push(run);
    return node;
  }
  const cell = (children: PdfNode[], style: Record<string, string> = {}): PdfNode =>
    el('pdf-cell', style, children);
  const tableOf = (rows: PdfNode[], style: Record<string, string> = {}): PdfNode =>
    el('pdf-table', style, rows, { columns: ['1fr', '1fr'] });
  const filler = (room: number): PdfNode => el('pdf-view', { height: String(AREA - room) });

  /** The boxes of `node` drawn on a sheet, in the trees of its placed boxes. */
  function boxesOf(laid: PageLayout, node: PdfNode): Box[] {
    const found: Box[] = [];
    const walk = (box: Box): void => {
      if (box.node === node) found.push(box);
      box.children.forEach(walk);
    };
    for (const placed of laid.placed) walk(placed.box);
    return found;
  }
  const linesOf = (laid: PageLayout, node: PdfNode): string[] =>
    boxesOf(laid, node).flatMap((box) => box.text?.lines.map((line) => line.text) ?? []);
  const words = (prefix: string, from: number, to: number): string[] =>
    Array.from({ length: to - from }, (_, i) => `${prefix}${String(from + i)}`);
  const piecesOf = (laid: PageLayout, row: PdfNode): PlacedBox[] =>
    laid.placed.filter((placed) => placed.box.node === row);

  it('splits a row with one long cell across sheets, its short neighbour on the first', () => {
    const long = lines(100);
    const short = lines(3, 10, 'b');
    const row = el('pdf-row', {}, [cell([long]), cell([short])]);
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(page([tableOf([row])]), warn);
    expect(pages).toHaveLength(2);
    expect(linesOf(pages[0]!, long)).toEqual(words('a', 0, 76));
    expect(linesOf(pages[1]!, long)).toEqual(words('a', 76, 100));
    expect(linesOf(pages[0]!, short)).toEqual(words('b', 0, 3));
    expect(linesOf(pages[1]!, short)).toEqual([]);
    const [first, second] = pages.map((laid) => piecesOf(laid, row));
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first![0]!.y).toBeCloseTo(CONTENT_TOP, 6);
    expect(first![0]!.box.h).toBeCloseTo(760, 6);
    expect(second![0]!.y).toBeCloseTo(CONTENT_TOP, 6);
    expect(second![0]!.box.h).toBeCloseTo(240, 6);
    // Both cells are drawn on both sheets, as tall as the piece, so the row's borders line up.
    for (const piece of [first![0]!, second![0]!]) {
      expect(piece.box.children.map((c) => c.h)).toEqual([piece.box.h, piece.box.h]);
      expect(piece.box.children.map((c) => c.y)).toEqual([0, 0]);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it('breaks each cell on its own, every piece as tall as its tallest cell piece', () => {
    const small = lines(100);
    const large = lines(60, 15, 'b');
    const row = el('pdf-row', {}, [cell([small]), cell([large])]);
    const pages = paginate(page([tableOf([row])]));
    expect(pages).toHaveLength(2);
    expect(linesOf(pages[0]!, small)).toHaveLength(76);
    expect(linesOf(pages[0]!, large)).toHaveLength(51);
    expect(linesOf(pages[1]!, small)).toHaveLength(24);
    expect(linesOf(pages[1]!, large)).toHaveLength(9);
    expect(piecesOf(pages[0]!, row)[0]!.box.h).toBeCloseTo(765, 6);
    expect(piecesOf(pages[1]!, row)[0]!.box.h).toBeCloseTo(240, 6);
    // Each cell's content starts at the top of the piece on the next sheet.
    for (const node of [small, large]) expect(boxesOf(pages[1]!, node)[0]!.y).toBeCloseTo(0, 6);
  });

  it('puts a note in a split cell on the piece where its point falls, once', () => {
    const block = (): PdfNode => el('pdf-view', { height: '500' });
    const [before, last, short, alone] = [
      el('pdf-note'),
      el('pdf-note'),
      el('pdf-note'),
      el('pdf-note'),
    ];
    const [a, b] = [block(), block()];
    const row = el('pdf-row', {}, [cell([a, before, b, last]), cell([lines(3, 10, 'b'), short])]);
    // A split row whose second cell holds the note only, starting on the second sheet.
    const other = el('pdf-row', {}, [cell([lines(100, 10, 'c')]), cell([alone])]);
    const pages = paginate(page([tableOf([row]), tableOf([other])]));
    expect(pages).toHaveLength(3);
    const sheets = (node: PdfNode): number[] =>
      pages.flatMap((laid, i) => boxesOf(laid, node).map(() => i));
    // Before the view that starts the second piece: there, at its top.
    expect(sheets(before)).toEqual([1]);
    expect(boxesOf(pages[1]!, before)[0]!.y).toBeCloseTo(boxesOf(pages[1]!, b)[0]!.y, 6);
    // The last child of a cell, at the very end of its content, with no padding below.
    expect(sheets(last)).toEqual([1]);
    expect(boxesOf(pages[1]!, last)[0]!.y).toBeCloseTo(500, 6);
    // In a cell that ends on the first piece, and in a cell with nothing else.
    expect(sheets(short)).toEqual([0]);
    expect(sheets(alone)).toEqual([1]);
    expect(pages[1]!.placed.filter((p) => p.box.node === other)).toHaveLength(1);
  });

  it('puts a note after a split row on its last piece, at its bottom', () => {
    const long = lines(100);
    const row = el('pdf-row', {}, [cell([long]), cell([])]);
    const after = el('pdf-note');
    const before = el('pdf-note');
    const pages = paginate(page([el('pdf-view', {}, [before, tableOf([row]), after])]));
    expect(pages).toHaveLength(2);
    const noteOn = (node: PdfNode): [number, PlacedBox] => {
      const index = pages.findIndex((laid) => laid.placed.some((p) => p.box.node === node));
      return [index, pages[index]!.placed.find((p) => p.box.node === node)!];
    };
    const [afterSheet, afterPlaced] = noteOn(after);
    expect(afterSheet).toBe(1);
    const last = piecesOf(pages[1]!, row)[0]!;
    expect(afterPlaced.y).toBeCloseTo(last.y + last.box.h, 6);
    const [beforeSheet, beforePlaced] = noteOn(before);
    expect(beforeSheet).toBe(0);
    expect(beforePlaced.y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('repeats the header above every piece', () => {
    const header = el('pdf-row', { height: '20' }, [cell([]), cell([])], { header: true });
    const long = lines(100);
    const row = el('pdf-row', {}, [cell([long]), cell([lines(3, 10, 'b')])]);
    const pages = paginate(page([tableOf([header, row])]));
    expect(pages).toHaveLength(2);
    for (const laid of pages) {
      expect(laid.placed.map((placed) => placed.box.node)).toEqual([header, row]);
      expect(laid.placed[1]!.y).toBeCloseTo(CONTENT_TOP + 20, 6);
    }
    // 749.89pt below the header: 74 lines.
    expect(linesOf(pages[0]!, long)).toEqual(words('a', 0, 74));
    expect(linesOf(pages[1]!, long)).toEqual(words('a', 74, 100));
  });

  it('keeps every piece beside the header in a sideways table with a row gap', () => {
    const header = el('pdf-row', { height: '20', width: '100' }, [cell([]), cell([])], {
      header: true,
    });
    const row = el('pdf-row', { width: '200' }, [cell([lines(100)]), cell([])]);
    const table = tableOf([header, row], { 'flex-direction': 'row', 'row-gap': '10' });
    const pages = paginate(page([table]));
    expect(pages).toHaveLength(2);
    for (const laid of pages) {
      expect(laid.placed.map((placed) => placed.box.node)).toEqual([header, row]);
      const [repeated, piece] = laid.placed;
      expect(repeated!.y).toBeCloseTo(CONTENT_TOP, 6);
      expect(piece!.y).toBeCloseTo(CONTENT_TOP, 6);
      expect(piece!.x).toBeCloseTo(repeated!.x + 100, 6);
    }
  });

  describe('a sideways table whose header is taller than the room left on the sheet', () => {
    const header = (): PdfNode =>
      el('pdf-row', { height: '100', width: '100' }, [cell([]), cell([])], { header: true });
    const sideways = (rows: PdfNode[]): PdfNode =>
      tableOf(rows, { 'flex-direction': 'row', 'row-gap': '10' });

    it('moves rows that fit beside it to the next sheet with the header', () => {
      const short = (): PdfNode =>
        el('pdf-row', { height: '20', width: '100' }, [cell([]), cell([])]);
      const [head, row, next, room] = [header(), short(), short(), filler(50)];
      const pages = paginate(page([room, sideways([head, row, next])]));
      expect(pages.map((laid) => laid.placed.map((placed) => placed.box.node))).toEqual([
        [room],
        [head, row, next],
      ]);
      for (const placed of pages[1]!.placed) expect(placed.y).toBeCloseTo(CONTENT_TOP, 6);
    });

    it('starts a split row on the next sheet with the header', () => {
      const [head, room] = [header(), filler(50)];
      const row = el('pdf-row', { width: '200' }, [cell([lines(100)]), cell([])]);
      const pages = paginate(page([room, sideways([head, row])]));
      expect(pages[0]!.placed.map((placed) => placed.box.node)).toEqual([room]);
      for (const laid of pages.slice(1)) {
        expect(laid.placed.map((placed) => placed.box.node)).toEqual([head, row]);
        for (const placed of laid.placed) {
          expect(placed.y).toBeCloseTo(CONTENT_TOP, 6);
          expect(bottom(placed)).toBeLessThanOrEqual(BOTTOM + 1e-6);
        }
      }
    });
  });

  it('splits a row that fits a page only without its header, keeping the header', () => {
    const header = el('pdf-row', { height: '20' }, [cell([]), cell([])], { header: true });
    const long = lines(75);
    const row = el('pdf-row', {}, [cell([long]), cell([])]);
    const pages = paginate(page([tableOf([header, row])]));
    expect(pages.map((laid) => laid.placed.map((placed) => placed.box.node))).toEqual([
      [header, row],
      [header, row],
    ]);
    expect(linesOf(pages[1]!, long)).toEqual(['a74']);
  });

  describe('a row that fits a page only without its header, with no break that fits below it', () => {
    const header = (): PdfNode => el('pdf-row', { height: '100' }, [cell([])], { header: true });
    const short = (): PdfNode => el('pdf-row', { height: '20' }, [cell([])]);
    /** A one-cell row of fixed-height views: it can break only between them. */
    const blocks = (...heights: number[]): PdfNode =>
      el('pdf-row', {}, [
        cell(heights.map((height) => el('pdf-view', { height: String(height) }))),
      ]);
    const layout = (rows: PdfNode[]): [PageLayout[], string[]] => {
      const warn = vi.fn<(message: string) => void>();
      const root = page([el('pdf-table', {}, rows, { columns: ['1fr'] })]);
      return [paginate(root, warn), warn.mock.calls.map(([message]) => message)];
    };
    const nodes = (pages: PageLayout[]): PdfNode[][] =>
      pages.map((laid) => laid.placed.map((placed) => placed.box.node));

    // 669.89pt below the header: the only break, at 680pt, does not fit there.
    it('draws the header once and moves the first row whole to the next sheet', () => {
      const [head, tall] = [header(), blocks(680, 20)];
      const [pages, warnings] = layout([head, tall]);
      expect(nodes(pages)).toEqual([[head], [tall]]);
      expect(pages[1]!.placed[0]!.y).toBeCloseTo(CONTENT_TOP, 6);
      expect(pages[1]!.placed[0]!.box.h).toBeCloseTo(700, 6);
      expect(pages.flatMap((laid) => laid.placed).every((p) => bottom(p) <= BOTTOM)).toBe(true);
      expect(warnings).toEqual([HEADER_WITHOUT_FIRST_ROW]);
    });

    it('places a later row whole on a sheet of its own, without the header', () => {
      const [head, first, tall] = [header(), short(), blocks(680, 20)];
      const [pages, warnings] = layout([head, first, tall]);
      expect(nodes(pages)).toEqual([[head, first], [tall]]);
      expect(pages[1]!.placed[0]!.y).toBeCloseTo(CONTENT_TOP, 6);
      expect(pages[1]!.placed[0]!.clipBottom).toBeUndefined();
      expect(warnings).toEqual([SKIPPED_HEADER]);
    });

    // The first piece fits (10pt), but the next one (680pt) does not fit below the header.
    it('does the same when only a later piece would not fit', () => {
      const [head, first, tall] = [header(), short(), blocks(10, 680, 10)];
      const [pages, warnings] = layout([head, first, tall]);
      expect(nodes(pages)).toEqual([[head, first], [tall]]);
      expect(pages[1]!.placed[0]!.clipBottom).toBeUndefined();
      expect(warnings).toEqual([SKIPPED_HEADER]);
    });

    it('still splits the row under the header when a break fits below it', () => {
      const [head, tall] = [header(), blocks(650, 50)];
      const [pages, warnings] = layout([head, tall]);
      expect(nodes(pages)).toEqual([
        [head, tall],
        [head, tall],
      ]);
      expect(pages.map((laid) => laid.placed[1]!.box.h)).toEqual([650, 50]);
      expect(warnings).toEqual([]);
    });

    // The view's 20pt bottom padding closes with the row: the last piece (660pt) needs 680pt
    // below the header, so the row can't split there, as when it is placed.
    it('counts the wrappers closing with the first row when it checks the split', () => {
      const [head, tall] = [header(), blocks(40, 660)];
      const warn = vi.fn<(message: string) => void>();
      const table = el('pdf-table', {}, [head, tall], { columns: ['1fr'] });
      const pages = paginate(page([el('pdf-view', { 'padding-bottom': '20' }, [table])]), warn);
      expect(nodes(pages).map((laid) => laid.filter((node) => node.tag === 'pdf-row'))).toEqual([
        [head],
        [tall],
      ]);
      expect(warn.mock.calls.map(([message]) => message)).toEqual([HEADER_WITHOUT_FIRST_ROW]);
    });
  });

  it('moves a row that fits on a page below its header whole, as before', () => {
    const header = el('pdf-row', { height: '20' }, [cell([]), cell([])], { header: true });
    const before = el('pdf-row', {}, [cell([lines(10)]), cell([])]);
    const long = lines(74);
    const row = el('pdf-row', {}, [cell([long]), cell([])]);
    const pages = paginate(page([tableOf([header, before, row])]));
    expect(pages).toHaveLength(2);
    expect(linesOf(pages[0]!, long)).toEqual([]);
    expect(linesOf(pages[1]!, long)).toHaveLength(74);
    expect(piecesOf(pages[1]!, row)[0]!.box).toBe(pages[1]!.placed[1]!.box);
    expect(pages[1]!.placed[1]!.box.children[0]!.children[0]!.node).toBe(long);
  });

  it('starts a row on this sheet only when a line of each non-empty cell fits', () => {
    const layoutWith = (room: number, other: PdfNode[]): PageLayout[] => {
      const row = el('pdf-row', {}, [cell([lines(100)]), cell(other)]);
      return paginate(page([filler(room), tableOf([row])]));
    };
    const short = lines(3, 10, 'b');
    const starts = layoutWith(35, [short]);
    expect(linesOf(starts[0]!, short)).toEqual(words('b', 0, 3));
    const heights = starts[0]!.placed.map((p) => p.box.h);
    expect(heights[0]).toBeCloseTo(AREA - 35, 3);
    expect(heights[1]).toBeCloseTo(30, 6);
    // One line is enough: orphans and widows don't apply inside a cell.
    const one = layoutWith(15, []);
    expect(one[0]!.placed.map((p) => p.box.h)[1]).toBeCloseTo(10, 6);
    const empty = layoutWith(35, []);
    expect(empty[0]!.placed).toHaveLength(2);
    // Less than a line left: the row starts on the next sheet.
    const none = layoutWith(5, [lines(3, 10, 'b')]);
    expect(none[0]!.placed).toHaveLength(1);
    expect(none[1]!.placed[0]!.y).toBeCloseTo(CONTENT_TOP, 6);
    // The neighbour opens with a box that cannot break and does not fit here.
    const block = el('pdf-view', { height: '50' });
    const blocked = layoutWith(35, [block]);
    expect(blocked[0]!.placed).toHaveLength(1);
    expect(boxesOf(blocked[1]!, block)).toHaveLength(1);
  });

  it('keeps a row with break-inside: avoid one unit, clipped, with the warning', () => {
    const row = el('pdf-row', { 'break-inside': 'avoid' }, [cell([lines(100)]), cell([])]);
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(page([tableOf([row])]), warn);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.placed[0]!.clipBottom).toBeCloseTo(BOTTOM, 6);
    expect(warn).toHaveBeenCalledWith(
      'ngpdf: pdf-row is taller than a page and is cut at the bottom',
    );
  });

  it('never splits a header row', () => {
    const header = el('pdf-row', {}, [cell([lines(100)]), cell([])], { header: true });
    const row = el('pdf-row', { height: '20' }, [cell([]), cell([])]);
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(page([tableOf([header, row])]), warn);
    expect(pages[0]!.placed).toHaveLength(1);
    expect(pages[0]!.placed[0]!.box.node).toBe(header);
    expect(pages[0]!.placed[0]!.clipBottom).toBeCloseTo(BOTTOM, 6);
    expect(warn).toHaveBeenCalledWith(
      'ngpdf: pdf-row header is taller than a page and is cut at the bottom',
    );
  });

  it('keeps a row of cells that cannot break one unit, clipped, with the warning', () => {
    const block = el('pdf-view', { height: '2000' });
    const row = el('pdf-row', {}, [cell([block]), cell([])]);
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(page([tableOf([row])]), warn);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.placed[0]!.box.node).toBe(row);
    expect(pages[0]!.placed[0]!.clipBottom).toBeCloseTo(BOTTOM, 6);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('moves a box that cannot break to the next piece, and clips one taller than a page', () => {
    const moved = el('pdf-view', { height: '300' });
    const before = lines(70);
    const after = lines(5, 10, 'cc');
    const row = el('pdf-row', {}, [cell([before, moved, after]), cell([])]);
    const pages = paginate(page([tableOf([row])]));
    expect(pages).toHaveLength(2);
    expect(linesOf(pages[0]!, before)).toHaveLength(70);
    expect(boxesOf(pages[0]!, moved)).toEqual([]);
    expect(boxesOf(pages[1]!, moved)[0]!.y).toBeCloseTo(0, 6);
    expect(linesOf(pages[1]!, after)).toEqual(words('cc', 0, 5));

    const huge = el('pdf-view', { height: '2000' });
    const tail = lines(10, 10, 'cc');
    const tall = el('pdf-row', {}, [cell([lines(10), huge, tail]), cell([])]);
    const warn = vi.fn<(message: string) => void>();
    const cut = paginate(page([tableOf([tall])]), warn);
    expect(cut).toHaveLength(3);
    expect(boxesOf(cut[1]!, huge)).toHaveLength(1);
    expect(cut[1]!.placed[0]!.clipBottom).toBeCloseTo(BOTTOM, 6);
    expect(linesOf(cut[2]!, tail)).toEqual(words('cc', 0, 10));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      'ngpdf: pdf-row is taller than a page and is cut at the bottom',
    );
  });

  it('breaks between the children of a column view inside a cell, slicing the view', () => {
    const texts = Array.from({ length: 10 }, (_, i) => lines(10, 10, `t${String(i)}-`));
    const view = el('pdf-view', { border: '1 solid #000' }, texts);
    const row = el('pdf-row', {}, [cell([view]), cell([])]);
    const pages = paginate(page([tableOf([row])]));
    expect(pages).toHaveLength(2);
    const [top, rest] = pages.map((laid) => boxesOf(laid, view)[0]!);
    expect(top!.cut).toEqual({ top: false, bottom: true });
    expect(rest!.cut).toEqual({ top: true, bottom: false });
    const all = pages.flatMap((laid) => texts.flatMap((t) => linesOf(laid, t)));
    expect(all).toHaveLength(100);
    expect(new Set(all).size).toBe(100);
  });

  it('breaks only between the children of a view when they cannot break', () => {
    const blocks = Array.from({ length: 20 }, () => el('pdf-view', { height: '50' }));
    const row = el('pdf-row', {}, [cell([el('pdf-view', {}, blocks)]), cell([])]);
    const pages = paginate(page([tableOf([row])]));
    expect(pages.map((laid) => blocks.filter((b) => boxesOf(laid, b).length > 0).length)).toEqual([
      15, 5,
    ]);
  });

  it('keeps room on the last sheet for the bottom of the table closing with the row', () => {
    const long = lines(151);
    const row = el('pdf-row', {}, [cell([long]), cell([])]);
    const pages = paginate(page([tableOf([row], { 'padding-bottom': '20' })]));
    expect(pages.map((laid) => linesOf(laid, long).length)).toEqual([76, 74, 1]);
  });

  it('slices cell and row borders and backgrounds per piece, with no border across a cut', () => {
    const style = { border: '1 solid #000', 'background-color': '#eee' };
    const row = el('pdf-row', { 'background-color': '#ddd' }, [
      cell([lines(100)], style),
      cell([lines(3)], style),
    ]);
    const table = tableOf([row], { border: '2 solid #000' });
    const pages = paginate(page([table]));
    expect(pages).toHaveLength(2);
    const [first, second] = pages.map((laid) => piecesOf(laid, row)[0]!);
    expect(first!.sliceTop).toBe(false);
    expect(first!.sliceBottom).toBe(true);
    expect(second!.sliceTop).toBe(true);
    expect(second!.sliceBottom).toBe(false);
    for (const c of first!.box.children) expect(c.cut).toEqual({ top: false, bottom: true });
    for (const c of second!.box.children) expect(c.cut).toEqual({ top: true, bottom: false });
    // The table's border runs down to the bottom of the row's piece on each sheet.
    for (const [index, laid] of pages.entries()) {
      const deco = laid.decorations.find((d) => d.box.node === table)!;
      const piece = index === 0 ? first! : second!;
      expect(deco.y + deco.box.h).toBeCloseTo(piece.y + piece.box.h + (index === 1 ? 2 : 0), 6);
    }
  });

  it('ends the wrappers around a split last row on its last sheet, not at the cut', () => {
    const row = el('pdf-row', {}, [cell([lines(100)]), cell([])]);
    const first = el('pdf-row', {}, [cell([lines(2)]), cell([])]);
    const table = tableOf([first, row], { border: '2 solid #000', 'border-radius': '4' });
    const view = el('pdf-view', { border: '1 solid #000' }, [table]);
    const pages = paginate(page([view]));
    expect(pages).toHaveLength(2);
    for (const node of [view, table]) {
      const pieces = pages.map((laid) => laid.decorations.find((d) => d.box.node === node)!);
      expect(pieces.map((d) => [d.sliceTop, d.sliceBottom])).toEqual([
        [false, true],
        [true, false],
      ]);
    }
    const tablePiece = pages[1]!.decorations.find((d) => d.box.node === table)!;
    const rowPiece = piecesOf(pages[1]!, row)[0]!;
    expect(tablePiece.y + tablePiece.box.h).toBeCloseTo(rowPiece.y + rowPiece.box.h + 2, 6);
  });

  it('draws the content of a split row from the top of each cell piece', () => {
    const short = lines(3, 10, 'b');
    const centred = el('pdf-row', { 'align-items': 'center' }, [cell([lines(100)]), cell([short])]);
    const pages = paginate(page([tableOf([centred])]));
    const piece = piecesOf(pages[0]!, centred)[0]!;
    expect(piece.box.children.map((c) => [c.y, c.h])).toEqual([
      [0, piece.box.h],
      [0, piece.box.h],
    ]);
    expect(boxesOf(pages[0]!, short)[0]!.y).toBeCloseTo(0, 6);
    // A stretched cell centres its content in the whole row; split, it starts at the top.
    const middle = lines(3, 10, 'b');
    const row = el('pdf-row', {}, [
      cell([lines(100)]),
      cell([middle], { 'justify-content': 'center' }),
    ]);
    const split = paginate(page([tableOf([row])]));
    expect(boxesOf(split[0]!, middle)[0]!.y).toBeCloseTo(0, 6);
    expect(linesOf(split[0]!, middle)).toEqual(words('b', 0, 3));
  });

  it('draws an absolute box in a split row on the sheet where its top lands', () => {
    const inner = el('pdf-view', { position: 'absolute', top: '900', height: '10', width: '10' });
    const relative = el('pdf-view', { position: 'relative' }, [lines(100), inner]);
    const outer = el('pdf-view', { position: 'absolute', top: '850', height: '10', width: '10' });
    const row = el('pdf-row', {}, [cell([relative]), cell([outer])]);
    const pages = paginate(page([tableOf([row])]));
    expect(pages).toHaveLength(2);
    expect(boxesOf(pages[0]!, inner)).toEqual([]);
    const piece = piecesOf(pages[1]!, row)[0]!;
    expect(piece.clipBottom).toBeCloseTo(BOTTOM, 6);
    // 900 - 760 points into the second piece.
    expect(boxesOf(pages[1]!, inner)[0]!.y).toBeCloseTo(140, 6);
    // Its containing block is the page: it moves like the piece its top lands in.
    const placed = pages[1]!.placed.find((p) => p.box.node === outer)!;
    expect(placed.y).toBeCloseTo(CONTENT_TOP + 850 - 760, 6);
  });

  it('keeps the anchor of a split cell on its first piece only', () => {
    const long = el('pdf-cell', {}, [lines(100)], { anchor: 'here' });
    const row = el('pdf-row', {}, [long, cell([])]);
    const root = page([tableOf([row])]);
    const anchors = collectAnchors(root);
    const ctx: LayoutContext = { yoga, metrics: writer, images: new Map(), anchors };
    const pages = paginatePage(root, resolveStyles(root), ctx);
    expect(pages).toHaveLength(2);
    expect(boxesOf(pages[0]!, long)[0]!.anchor).toBeDefined();
    expect(boxesOf(pages[1]!, long)[0]!.anchor).toBeUndefined();
  });
});

describe('paginatePage: pdf-note', () => {
  // No page number: the content runs down to the bottom padding.
  const BOTTOM = A4_HEIGHT - PADDING;
  const AREA = BOTTOM - CONTENT_TOP;
  const filler = (room: number): PdfNode => el('pdf-view', { height: String(AREA - room) });
  const block = (style: Record<string, string> = {}, props: Record<string, unknown> = {}) =>
    el('pdf-view', { height: '20', ...style }, [], props);
  const note = (style: Record<string, string> = {}): PdfNode => el('pdf-note', style);
  const sheetOf = (pages: PageLayout[], node: PdfNode): number =>
    pages.findIndex((laid) => laid.placed.some((p) => p.box.node === node));
  const placedOf = (pages: PageLayout[], node: PdfNode): PlacedBox => {
    const found = pages.flatMap((laid) => laid.placed).find((p) => p.box.node === node);
    if (!found) throw new Error('not placed');
    return found;
  };

  it('is never a unit: it takes no room and starts no sheet', () => {
    const [a, b] = [block(), block()];
    const marked = note();
    const pages = paginate(page([filler(60), a, marked, b]));
    expect(pages).toHaveLength(1);
    expect(placedOf(pages, b).y).toBeCloseTo(placedOf(pages, a).y + 20, 6);
    expect(placedOf(pages, marked)).toMatchObject({ x: PADDING });
    expect(placedOf(pages, marked).y).toBeCloseTo(placedOf(pages, b).y, 6);
  });

  it('goes with the content after it when that moves to the next sheet', () => {
    const next = block();
    const marked = note();
    const pages = paginate(page([filler(10), marked, next]));
    expect(sheetOf(pages, next)).toBe(1);
    expect(sheetOf(pages, marked)).toBe(1);
    expect(placedOf(pages, marked).y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('goes with the content after it across a break before or after', () => {
    const [before, after] = [block({}, { breakBefore: true }), block()];
    const [first, second] = [note(), note()];
    const pages = paginate(
      page([
        block(),
        el('pdf-view', {}, [first, before]),
        el('pdf-view', {}, [block({ 'break-after': 'page' }), second, after]),
      ]),
    );
    expect(pages).toHaveLength(3);
    expect(sheetOf(pages, first)).toBe(1);
    expect(placedOf(pages, first).y).toBeCloseTo(CONTENT_TOP, 6);
    expect(sheetOf(pages, second)).toBe(2);
    expect(placedOf(pages, second).y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('starts where a wrapper after it starts, before its padding', () => {
    const marked = note();
    const card = el('pdf-view', { 'padding-top': '8' }, [block(), block()]);
    const pages = paginate(page([filler(10), marked, card]));
    expect(sheetOf(pages, marked)).toBe(1);
    expect(placedOf(pages, marked).y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('stays with the content before it when it is the last child', () => {
    const last = block();
    const marked = note();
    const next = block();
    // An absolute box or another note after it does not count as content after it.
    const stamp = el('pdf-view', { position: 'absolute', top: '0', width: '5', height: '5' });
    const pages = paginate(
      page([filler(30), el('pdf-view', {}, [last, marked, stamp, note()]), next]),
    );
    expect(sheetOf(pages, next)).toBe(1);
    expect(sheetOf(pages, marked)).toBe(0);
    expect(placedOf(pages, marked).y).toBeCloseTo(placedOf(pages, last).y + 20, 6);
    const end = note();
    const alone = paginate(page([filler(30), block(), end]));
    expect(sheetOf(alone, end)).toBe(0);
  });

  it('goes on the first sheet of a page with nothing else', () => {
    const marked = note();
    const pages = paginate(page([marked]));
    expect(pages).toHaveLength(1);
    expect(placedOf(pages, marked)).toMatchObject({ x: PADDING, y: CONTENT_TOP });
  });

  it('is drawn with a unit that holds it', () => {
    const marked = note();
    const rowView = el('pdf-view', { 'flex-direction': 'row' }, [block(), marked]);
    const only = el('pdf-view', {}, [note()]);
    const pages = paginate(page([rowView, only]));
    expect(pages[0]!.placed.map((p) => p.box.node)).toEqual([rowView, only]);
    expect(placedOf(pages, rowView).box.children.map((c) => c.node)).toContain(marked);
  });

  it('is written on every sheet inside a fixed view', () => {
    const marked = note();
    const header = el('pdf-view', { height: '20' }, [marked], { fixed: 'top' });
    const pages = paginate(page([header, ...Array.from({ length: 60 }, () => block())]));
    expect(pages.length).toBeGreaterThan(1);
    for (const laid of pages) {
      expect(laid.placed[0]!.box.children[0]!.node).toBe(marked);
    }
  });

  it('follows the absolute rules, not the neighbour rule, with position: absolute', () => {
    const marked = note({ position: 'absolute', top: String(AREA + 2), left: '0' });
    const first = filler(10);
    const next = block({ 'margin-top': '20' });
    const pages = paginate(page([first, marked, next]));
    // On the neighbour rule it would sit on the first sheet, with `first`.
    const early = note({ position: 'absolute', top: '0', left: '0' });
    const moved = paginate(page([first, early, next]));
    expect(sheetOf(pages, marked)).toBe(1);
    expect(placedOf(pages, marked).y).toBeCloseTo(CONTENT_TOP, 6);
    expect(sheetOf(moved, early)).toBe(0);
    expect(sheetOf(moved, next)).toBe(1);
  });

  it('moves with a relative wrapper around it', () => {
    const marked = note();
    const pages = paginate(
      page([el('pdf-view', { position: 'relative', top: '30' }, [block(), marked, block()])]),
    );
    expect(placedOf(pages, marked).y).toBeCloseTo(CONTENT_TOP + 20 + 30, 6);
  });
});

describe('paginatePage: flex-wrap', () => {
  const CUT = 'ngpdf: pdf-view is taller than a page and is cut at the bottom';
  // 523.28pt of content width: five 100pt cards to a line.
  const cards = (count: number, size = 100): PdfNode[] =>
    Array.from({ length: count }, () =>
      el('pdf-view', { width: String(size), height: String(size) }),
    );

  /** The page y of every box whose node is in `nodes`, on one sheet. */
  function topsOn(laid: PageLayout, nodes: readonly PdfNode[]): number[] {
    const tops: number[] = [];
    const walk = (box: Box, y: number): void => {
      if (nodes.includes(box.node)) tops.push(y);
      for (const child of box.children) walk(child, y + child.y);
    };
    for (const placed of laid.placed) walk(placed.box, placed.y);
    return tops;
  }

  it('breaks a wrapped grid between its lines, with the row gap dropped at the break', () => {
    const items = cards(40);
    const grid = el('pdf-view', { 'flex-flow': 'row wrap', 'row-gap': '10' }, items);
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(page([grid, pageNumber()]), warn);
    expect(warn).not.toHaveBeenCalled();
    expect(pages).toHaveLength(2);
    const [first, second] = pages.map((laid) => topsOn(laid, items));
    // Seven lines of five fit 760.89pt: 6 * 110 + 100.
    expect(first).toHaveLength(35);
    expect(second).toHaveLength(5);
    expect(Math.max(...first!) + 100).toBeLessThanOrEqual(CONTENT_BOTTOM);
    expect(first![5]! - first![0]!).toBeCloseTo(110, 6);
    for (const top of second!) expect(top).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('places the lines of wrap-reverse top to bottom, the first line last', () => {
    const items = cards(40);
    const grid = el('pdf-view', { 'flex-flow': 'row wrap-reverse', 'row-gap': '10' }, items);
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(page([grid, pageNumber()]), warn);
    expect(warn).not.toHaveBeenCalled();
    expect(pages).toHaveLength(2);
    expect(topsOn(pages[0]!, items.slice(35))).toEqual(Array(5).fill(CONTENT_TOP));
    expect(topsOn(pages[1]!, items.slice(0, 5))).toEqual(Array(5).fill(CONTENT_TOP));
    expect(topsOn(pages[1]!, items)).toHaveLength(5);
  });

  it('makes each line a unit, so it moves whole', () => {
    // Lines of different heights: the tall card takes its line to the next sheet.
    const items = [...cards(30), el('pdf-view', { width: '100', height: '300' }), ...cards(4)];
    const grid = el('pdf-view', { 'flex-flow': 'row wrap' }, items);
    const pages = paginate(page([grid, pageNumber()]));
    expect(pages).toHaveLength(2);
    const second = topsOn(pages[1]!, items);
    expect(second).toHaveLength(5);
    for (const top of second) expect(top).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('puts a line taller than a page on a sheet of its own, cut at the bottom', () => {
    const tall = el('pdf-view', { width: '100', height: '900' });
    const items = [...cards(5), tall, ...cards(9)];
    const grid = el('pdf-view', { 'flex-flow': 'row wrap' }, items);
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(page([grid, pageNumber()]), warn);
    expect(warn).toHaveBeenCalledWith(CUT);
    expect(pages).toHaveLength(3);
    expect(topsOn(pages[0]!, items)).toHaveLength(5);
    // The tall card's line: it and four cards.
    expect(topsOn(pages[1]!, [tall])).toEqual([CONTENT_TOP]);
    expect(topsOn(pages[1]!, items)).toHaveLength(5);
    expect(pages[1]!.placed[0]!.clipBottom).toBe(CONTENT_BOTTOM);
    expect(topsOn(pages[2]!, items)).toHaveLength(5);
  });

  it('slices the background and border of a wrapped row across sheets', () => {
    const grid = el(
      'pdf-view',
      {
        'flex-flow': 'row wrap',
        padding: '5',
        'border-width': '1',
        'background-color': '#eeeeee',
      },
      cards(40),
    );
    const pages = paginate(page([grid, pageNumber()]));
    expect(pages).toHaveLength(2);
    const pieces = pages.map((laid) => laid.decorations.filter((d) => d.box.node === grid));
    expect(pieces.map((list) => list.length)).toEqual([1, 1]);
    const [head, tail] = pieces.map((list) => list[0]!);
    expect(head).toMatchObject({ y: CONTENT_TOP, sliceTop: false, sliceBottom: true });
    expect(tail).toMatchObject({ y: CONTENT_TOP, sliceTop: true, sliceBottom: false });
    // The lines are drawn in the content box, without the row's own background a second time.
    for (const placed of pages[0]!.placed) {
      expect(placed.box.style.backgroundColor).toBeNull();
      expect(placed.x).toBeCloseTo(PADDING + 6, 6);
    }
  });

  it('keeps break-inside: avoid on a wrapped row that fits a page', () => {
    const grid = el('pdf-view', { 'flex-flow': 'row wrap', 'break-inside': 'avoid' }, cards(10));
    const pages = paginate(page([el('pdf-view', { height: '700' }), grid, pageNumber()]));
    expect(pages).toHaveLength(2);
    expect(topsOn(pages[1]!, grid.children)).toHaveLength(10);
  });

  it('breaks a wrapping page between its lines', () => {
    const items = cards(40);
    const root = page([...items, pageNumber()], {
      padding: String(PADDING),
      'flex-flow': 'row wrap',
      'row-gap': '10',
    });
    const pages = paginate(root);
    expect(pages).toHaveLength(2);
    expect(topsOn(pages[0]!, items)).toHaveLength(35);
    const second = topsOn(pages[1]!, items);
    expect(second).toHaveLength(5);
    for (const top of second) expect(top).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('names a wrapped line of a page that is taller than a page in the warning', () => {
    const tall = el('pdf-view', { width: '100', height: '900' });
    const items = [...cards(5), tall];
    const root = page([...items, pageNumber()], {
      padding: String(PADDING),
      'flex-flow': 'row wrap',
    });
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(root, warn);
    expect(warn).toHaveBeenCalledWith(
      'ngpdf: a wrapped line of pdf-page is taller than a page and is cut at the bottom',
    );
    expect(warn).not.toHaveBeenCalledWith(
      'ngpdf: pdf-page is taller than a page and is cut at the bottom',
    );
    expect(pages).toHaveLength(2);
    expect(topsOn(pages[1]!, [tall])).toEqual([CONTENT_TOP]);
  });

  it('puts a note after the last child of a wrap-reverse row on that child sheet', () => {
    const items = cards(40);
    const note = el('pdf-note');
    const grid = el('pdf-view', { 'flex-flow': 'row wrap-reverse', 'row-gap': '10' }, [
      ...items,
      note,
    ]);
    const pages = paginate(page([grid, pageNumber()]));
    expect(pages).toHaveLength(2);
    // The last card is on the top line, on the first sheet.
    expect(topsOn(pages[0]!, [items.at(-1)!])).toEqual([CONTENT_TOP]);
    expect(topsOn(pages[0]!, [note])).toHaveLength(1);
    expect(topsOn(pages[1]!, [note])).toHaveLength(0);
  });

  it('puts a note between lines of a wrap-reverse row with the line after it', () => {
    const items = cards(40);
    const note = el('pdf-note');
    const grid = el('pdf-view', { 'flex-flow': 'row wrap-reverse', 'row-gap': '10' }, [
      ...items.slice(0, 5),
      note,
      ...items.slice(5),
    ]);
    const pages = paginate(page([grid, pageNumber()]));
    expect(pages).toHaveLength(2);
    // The first line is the lowest, alone on the second sheet; the next one ends the first sheet.
    expect(topsOn(pages[1]!, items.slice(0, 5))).toHaveLength(5);
    expect(topsOn(pages[0]!, items.slice(5, 10))).toHaveLength(5);
    expect(topsOn(pages[0]!, [note])).toHaveLength(1);
    expect(topsOn(pages[1]!, [note])).toHaveLength(0);
  });

  it('keeps a row without flex-wrap as one unit', () => {
    const items = cards(3);
    const row = el('pdf-view', { 'flex-direction': 'row' }, items);
    const pages = paginate(page([row, pageNumber()]));
    expect(pages[0]!.placed.filter((placed) => placed.box.node === row)).toHaveLength(1);
  });

  it('keeps a column that wraps into columns as one unit', () => {
    const items = Array.from({ length: 20 }, () => el('pdf-view', { height: '100' }));
    const column = el(
      'pdf-view',
      { 'flex-wrap': 'wrap', height: '1000', 'align-content': 'flex-start' },
      items.map((item) => {
        item.rawStyle = { width: '100', height: '100' };
        return item;
      }),
    );
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(page([column, pageNumber()]), warn);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.placed.filter((placed) => placed.box.node === column)).toHaveLength(1);
    expect(warn).toHaveBeenCalledWith(CUT);
  });

  it('still splits a column with flex-wrap whose children stay in one column', () => {
    const items = Array.from({ length: 50 }, () => el('pdf-view', { height: '20' }));
    const column = el('pdf-view', { 'flex-wrap': 'wrap' }, items);
    const pages = paginate(page([column, pageNumber()]));
    expect(pages).toHaveLength(2);
  });

  it('keeps absolute children and notes of a wrapped row', () => {
    const marker = el('pdf-view', {
      position: 'absolute',
      top: '0',
      left: '0',
      width: '5',
      height: '5',
    });
    const note = el('pdf-note');
    const items = cards(40);
    const grid = el('pdf-view', { 'flex-flow': 'row wrap', position: 'relative' }, [
      marker,
      ...items.slice(0, 35),
      note,
      ...items.slice(35),
    ]);
    const pages = paginate(page([grid, pageNumber()]));
    expect(pages).toHaveLength(2);
    expect(topsOn(pages[0]!, [marker])).toEqual([CONTENT_TOP]);
    // The note after the seventh line goes with the eighth, which starts the second sheet.
    expect(topsOn(pages[0]!, [note])).toHaveLength(0);
    expect(topsOn(pages[1]!, [note])).toHaveLength(1);
  });
});

describe('paginatePage: row views taller than a page', () => {
  // No page number: 769.89pt of content, 76 lines of 10pt.
  const AREA = A4_HEIGHT - 2 * PADDING;
  const BOTTOM = CONTENT_TOP + AREA;
  const CUT = 'ngpdf: pdf-view is taller than a page and is cut at the bottom';
  const row = (children: PdfNode[], style: Record<string, string> = {}): PdfNode =>
    el('pdf-view', { 'flex-direction': 'row', ...style }, children);
  const column = (children: PdfNode[], style: Record<string, string> = {}): PdfNode =>
    el('pdf-view', { 'flex-grow': '1', ...style }, children);
  const filler = (room: number): PdfNode => el('pdf-view', { height: String(AREA - room) });

  /** A text of `count` lines, one word per line, each `size` points high. */
  function lines(count: number, size = 10, prefix = 'a'): PdfNode {
    const words = Array.from({ length: count }, (_, i) => `${prefix}${String(i)}`).join(' ');
    const style = { width: String(2.5 * size), 'font-size': String(size), 'line-height': '1' };
    const node = el('pdf-text', style);
    const run = createNode('text', '', words);
    run.parent = node;
    node.children.push(run);
    return node;
  }
  /** The boxes of `node` drawn on a sheet, with their page y, in the trees of its placed boxes. */
  function boxesOf(laid: PageLayout, node: PdfNode): { box: Box; y: number }[] {
    const found: { box: Box; y: number }[] = [];
    const walk = (box: Box, y: number): void => {
      if (box.node === node) found.push({ box, y });
      for (const child of box.children) walk(child, y + child.y);
    };
    for (const placed of laid.placed) walk(placed.box, placed.y);
    return found;
  }
  const linesOf = (laid: PageLayout, node: PdfNode): string[] =>
    boxesOf(laid, node).flatMap(({ box }) => box.text?.lines.map((line) => line.text) ?? []);
  const words = (prefix: string, from: number, to: number): string[] =>
    Array.from({ length: to - from }, (_, i) => `${prefix}${String(from + i)}`);
  const piecesOf = (laid: PageLayout, node: PdfNode): PlacedBox[] =>
    laid.placed.filter((placed) => placed.box.node === node);

  it('splits a two-column row view with one long column, the short one on the first sheet', () => {
    const article = lines(100);
    const sidebar = lines(3, 10, 'b');
    const view = row([column([article]), column([sidebar], { width: '150', 'flex-grow': '0' })]);
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(page([view]), warn);
    expect(warn).not.toHaveBeenCalled();
    expect(pages).toHaveLength(2);
    expect(linesOf(pages[0]!, article)).toEqual(words('a', 0, 76));
    expect(linesOf(pages[1]!, article)).toEqual(words('a', 76, 100));
    expect(linesOf(pages[0]!, sidebar)).toEqual(words('b', 0, 3));
    expect(linesOf(pages[1]!, sidebar)).toEqual([]);
    const [first, second] = pages.map((laid) => piecesOf(laid, view));
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first![0]!).toMatchObject({ y: CONTENT_TOP, sliceTop: false, sliceBottom: true });
    expect(second![0]!).toMatchObject({ y: CONTENT_TOP, sliceTop: true, sliceBottom: false });
    expect(first![0]!.box.h).toBeCloseTo(760, 6);
    expect(second![0]!.box.h).toBeCloseTo(240, 6);
    // The article goes on at the top of the second sheet.
    expect(boxesOf(pages[1]!, article)[0]!.y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('splits a row pdf-link, each piece one link area over its part', () => {
    const long = lines(100);
    const link = el('pdf-link', { 'flex-direction': 'row' }, [long, lines(3, 10, 'b')], {
      href: 'https://example.com/survey',
    });
    const pages = paginate(page([link]));
    expect(pages).toHaveLength(2);
    expect(linesOf(pages[0]!, long)).toEqual(words('a', 0, 76));
    expect(linesOf(pages[1]!, long)).toEqual(words('a', 76, 100));
    const pieces = pages.map((laid) => piecesOf(laid, link));
    expect(pieces.map((list) => list.map((p) => p.box.link))).toEqual([
      ['https://example.com/survey'],
      ['https://example.com/survey'],
    ]);
    // Only the piece carries the link: the boxes around its children don't add areas of their own.
    for (const [piece] of pieces) {
      expect(piece!.box.children.every((child) => child.link === undefined)).toBe(true);
    }
    expect(pieces.map(([piece]) => piece!.box.h)).toEqual([
      expect.closeTo(760, 6),
      expect.closeTo(240, 6),
    ]);
  });

  it('breaks each child on its own, every piece as tall as its tallest child piece', () => {
    // Texts straight in the row break between their lines too.
    const small = lines(100);
    const large = lines(60, 15, 'b');
    const view = row([small, large]);
    const pages = paginate(page([view]));
    expect(pages).toHaveLength(2);
    expect(linesOf(pages[0]!, small)).toHaveLength(76);
    expect(linesOf(pages[0]!, large)).toHaveLength(51);
    expect(linesOf(pages[1]!, small)).toHaveLength(24);
    expect(linesOf(pages[1]!, large)).toHaveLength(9);
    expect(piecesOf(pages[0]!, view)[0]!.box.h).toBeCloseTo(765, 6);
    expect(piecesOf(pages[1]!, view)[0]!.box.h).toBeCloseTo(240, 6);
  });

  it('draws a stretched short child down every piece, and one that is not only on its own', () => {
    const shade = { 'background-color': '#eeeeee', border: '1 solid #000' };
    const stretched = column([lines(3, 10, 'b')], { ...shade, 'flex-grow': '0', width: '100' });
    const view = row([column([lines(100)]), stretched]);
    const pages = paginate(page([view]));
    expect(pages).toHaveLength(2);
    const [head, tail] = pages.map((laid) => boxesOf(laid, stretched)[0]!.box);
    expect(head!.h).toBeCloseTo(760, 6);
    expect(head!.cut).toMatchObject({ top: false, bottom: true });
    expect(tail!.h).toBeCloseTo(240, 6);
    expect(tail!.cut).toMatchObject({ top: true, bottom: false });

    const short = column([lines(3, 10, 'b')], { ...shade, 'flex-grow': '0', width: '100' });
    const top = row([column([lines(100)]), short], { 'align-items': 'flex-start' });
    const [first, second] = paginate(page([top])).map((laid) => boxesOf(laid, short));
    expect(first!.map(({ box }) => box.h)).toEqual([expect.closeTo(32, 6)]);
    expect(second).toEqual([]);
  });

  it('measures a child that can not break by its content, not by the stretched row', () => {
    // A nested row and an empty bar, both stretched to the row's height, need no room of their own.
    const icons = row([el('pdf-view', { width: '10', height: '10' })]);
    const bar = el('pdf-view', { width: '4', 'background-color': '#333333' });
    const long = lines(100);
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(page([row([bar, column([long]), icons])]), warn);
    expect(warn).not.toHaveBeenCalled();
    expect(pages).toHaveLength(2);
    expect(linesOf(pages[1]!, long)).toEqual(words('a', 76, 100));
    // The empty bar has nothing to slice, and still runs down both pieces.
    const bars = pages.map((laid) => boxesOf(laid, bar).map(({ box }) => box));
    expect(bars.map((list) => list.map((box) => box.h))).toEqual([
      [expect.closeTo(760, 6)],
      [expect.closeTo(240, 6)],
    ]);
    expect(bars[0]![0]!.cut).toMatchObject({ top: false, bottom: true });
    expect(bars[1]![0]!.cut).toMatchObject({ top: true, bottom: false });
  });

  it('draws a stretched picture once, on the first piece', () => {
    const svg = el('pdf-svg', { width: '50' });
    const pages = paginate(page([row([column([lines(100)]), svg])]));
    expect(pages).toHaveLength(2);
    expect(boxesOf(pages[0]!, svg)).toHaveLength(1);
    expect(boxesOf(pages[1]!, svg)).toEqual([]);
  });

  it('keeps the space above a child that starts lower in the row', () => {
    const long = lines(100);
    const pushed = lines(3, 10, 'b');
    pushed.rawStyle = { ...pushed.rawStyle, 'margin-top': '30' };
    const pages = paginate(page([row([long, pushed])]));
    expect(boxesOf(pages[0]!, pushed)[0]!.y).toBeCloseTo(CONTENT_TOP + 30, 6);
    expect(boxesOf(pages[0]!, long)[0]!.y).toBeCloseTo(CONTENT_TOP, 6);
  });

  it('slices the background and border per piece, with no border across a cut', () => {
    const style = { padding: '5', 'border-width': '1', 'background-color': '#eeeeee' };
    const view = row([column([lines(100)]), column([lines(3, 10, 'b')])], style);
    const pages = paginate(page([view]));
    expect(pages).toHaveLength(2);
    const [head, tail] = pages.map((laid) => piecesOf(laid, view)[0]!);
    expect(head).toMatchObject({ sliceTop: false, sliceBottom: true, clipBottom: BOTTOM });
    expect(tail).toMatchObject({ sliceTop: true, sliceBottom: false });
    // The row's own decorations are drawn with its pieces, not again as a wrapper.
    expect(pages.flatMap((laid) => laid.decorations).filter((d) => d.box.node === view)).toEqual(
      [],
    );
    expect(head!.box.style.backgroundColor).not.toBeNull();
  });

  it('keeps a row view with break-inside: avoid as one unit, cut with a warning', () => {
    const view = row([column([lines(100)]), column([lines(3, 10, 'b')])], {
      'break-inside': 'avoid',
    });
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(page([view]), warn);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.placed).toHaveLength(1);
    expect(pages[0]!.placed[0]!.clipBottom).toBe(BOTTOM);
    expect(warn).toHaveBeenCalledWith(CUT);
  });

  it.each([
    ['a fixed height', { height: '1200' }],
    ['overflow: hidden', { overflow: 'hidden' }],
  ])('keeps a row view with %s as one unit', (_, style) => {
    const view = row([column([lines(100)])], style);
    const pages = paginate(page([view]));
    expect(pages.flatMap((laid) => piecesOf(laid, view))).toHaveLength(1);
  });

  it('moves a row view that fits a page whole to the next sheet', () => {
    const first = filler(100);
    const view = row([column([lines(20)]), column([lines(3, 10, 'b')])]);
    const pages = paginate(page([first, view]));
    expect(pages).toHaveLength(2);
    expect(piecesOf(pages[1]!, view)).toHaveLength(1);
    expect(piecesOf(pages[1]!, view)[0]!).toMatchObject({ y: CONTENT_TOP });
    expect(piecesOf(pages[1]!, view)[0]!.sliceTop).toBeUndefined();
  });

  it('starts a tall row view on the current sheet when a line of each child fits there', () => {
    const first = filler(50);
    const long = lines(100);
    const view = row([long, lines(3, 10, 'b')]);
    const pages = paginate(page([first, view]));
    expect(pages).toHaveLength(3);
    expect(linesOf(pages[0]!, long)).toEqual(words('a', 0, 5));
    expect(linesOf(pages[1]!, long)).toEqual(words('a', 5, 81));
  });

  it('splits a row view inside a column view, the column sliced around it', () => {
    const long = lines(100);
    const view = row([long, lines(3, 10, 'b')]);
    const outer = el('pdf-view', { padding: '10', 'background-color': '#eeeeee' }, [view]);
    const pages = paginate(page([outer]));
    expect(pages).toHaveLength(2);
    expect(linesOf(pages[0]!, long)).toEqual(words('a', 0, 75));
    expect(linesOf(pages[1]!, long)).toEqual(words('a', 75, 100));
    const sides = pages.map((laid) => laid.decorations.filter((d) => d.box.node === outer));
    expect(sides.map((list) => list.length)).toEqual([1, 1]);
    // The last piece keeps the column's bottom padding below it on the second sheet.
    const tail = piecesOf(pages[1]!, view)[0]!;
    const outerTail = sides[1]![0]!;
    expect(outerTail.y + outerTail.box.h).toBeCloseTo(tail.y + tail.box.h + 10, 6);
  });

  it('puts an absolute box of a relative row view on the piece where its top lands', () => {
    const stamp = el('pdf-view', {
      position: 'absolute',
      top: '900',
      left: '0',
      width: '20',
      height: '20',
    });
    const view = row([lines(100), stamp], { position: 'relative' });
    const pages = paginate(page([view]));
    expect(pages).toHaveLength(2);
    expect(boxesOf(pages[0]!, stamp)).toHaveLength(0);
    const [found] = boxesOf(pages[1]!, stamp);
    // Flow y 900 is line 90; the second piece starts at line 76.
    expect(found!.y).toBeCloseTo(CONTENT_TOP + 140, 6);
  });

  it('leaves a break-after: avoid chain into a tall row view where it is, as for a table row', () => {
    const first = filler(100);
    const heading = el('pdf-view', { height: '20', 'break-after': 'avoid' });
    const long = lines(100);
    const pages = paginate(page([first, heading, row([long])]));
    expect(pages[0]!.placed.map((p) => p.box.node)).toContain(heading);
    expect(linesOf(pages[0]!, long)).toEqual(words('a', 0, 8));
  });

  it('does not move a tall row view for its min-presence-ahead', () => {
    const first = filler(100);
    const long = lines(100);
    const view = row([long], { 'min-presence-ahead': '200' });
    const pages = paginate(page([first, view, el('pdf-view', { height: '10' })]));
    expect(linesOf(pages[0]!, long)).toEqual(words('a', 0, 10));
  });

  it('counts a child min-presence-ahead for the whole row view, as a cell does for its row', () => {
    const first = filler(100);
    const short = lines(3);
    short.rawStyle = { ...short.rawStyle, 'min-presence-ahead': '200' };
    const view = row([short]);
    const pages = paginate(page([first, view, el('pdf-view', { height: '10' })]));
    expect(piecesOf(pages[1]!, view)).toHaveLength(1);
  });

  it('splits a wrapped line taller than a page like a row view', () => {
    const long = el('pdf-view', { width: '100' }, [lines(100)]);
    const cards = Array.from({ length: 5 }, () => el('pdf-view', { width: '100', height: '100' }));
    const grid = el('pdf-view', { 'flex-flow': 'row wrap' }, [...cards, long]);
    const warn = vi.fn<(message: string) => void>();
    const pages = paginate(page([grid]), warn);
    expect(warn).not.toHaveBeenCalled();
    expect(pages).toHaveLength(2);
    const text = long.children[0]!;
    // The cards' line fills the first sheet down to 100pt; the long line starts below it.
    expect(linesOf(pages[0]!, text)).toEqual(words('a', 0, 66));
    expect(linesOf(pages[1]!, text)).toEqual(words('a', 66, 100));
  });
});

describe('paginatePage: auto height', () => {
  const MM80 = (80 * 72) / 25.4;
  const LIMIT = 14400;
  const TALLER =
    'ngpdf: a pdf-page with an auto height is taller than 14400pt and breaks onto more sheets';
  const block = (height: number, style: Record<string, string> = {}): PdfNode =>
    el('pdf-view', { height: String(height), ...style });
  const fixed = (where: 'top' | 'bottom', height: number): PdfNode =>
    el('pdf-view', { height: String(height) }, [], { fixed: where });
  const auto = (children: PdfNode[], style: Record<string, string> = { padding: '10' }) =>
    page(children, style, { size: [226, 'auto'] });

  it.each([
    [[226, 'auto'], 226],
    [['80mm', 'auto'], MM80],
    [['80mm', ' AUTO '], MM80],
    ['80mm auto', MM80],
    ['  80mm\tAuto ', MM80],
    ['226 auto', 226],
  ])('takes %j as a fixed width and an auto height', (size, width) => {
    const laid = pageSize(el('pdf-page', {}, [], { size }));
    expect(laid.width).toBeCloseTo(width, 9);
    expect(laid.auto).toBe(true);
    expect(laid.height).toBe(LIMIT);
  });

  it.each([[['auto', 400]], [['auto', 'auto']], ['auto 400'], ['auto auto'], ['auto']])(
    'rejects %j: only the height may be auto',
    (size) => {
      expect(() => pageSize(el('pdf-page', {}, [], { size }))).toThrow(
        /^ngpdf: unknown page size ".*" on pdf-page$/,
      );
    },
  );

  it('has no auto flag on a page of fixed size', () => {
    expect(pageSize(el('pdf-page', {}, [], { size: [226, 400] }))).toEqual({
      width: 226,
      height: 400,
    });
  });

  it('throws on landscape with an auto height', () => {
    const node = el('pdf-page', {}, [], { size: [226, 'auto'], orientation: 'landscape' });
    expect(() => pageSize(node)).toThrow(
      'ngpdf: orientation "landscape" needs a page height; pdf-page has an auto height',
    );
    expect(() =>
      pageSize(el('pdf-page', {}, [], { size: [226, 'auto'], orientation: 'portrait' })),
    ).not.toThrow();
  });

  it('makes one sheet as tall as its content and padding', () => {
    const pages = paginate(auto([block(30), block(50, { 'margin-top': '5' })]));
    expect(pages).toHaveLength(1);
    const [laid] = pages;
    expect(laid!.width).toBe(226);
    expect(laid!.height).toBeCloseTo(10 + 30 + 5 + 50 + 10, 6);
    expect(laid!.content).toEqual({ x: 10, y: 10, w: 206, h: 85 });
    expect(laid!.placed.map((placed) => placed.y)).toEqual([10, 45]);
  });

  it('counts the border and the bottom margin of the last child', () => {
    const pages = paginate(
      auto([block(30, { 'margin-bottom': '7' })], { padding: '10', 'border-width': '2' }),
    );
    expect(pages[0]!.height).toBeCloseTo(12 + 30 + 7 + 12, 6);
  });

  it('is only its padding tall when it has no content', () => {
    expect(paginate(auto([]))[0]!.height).toBeCloseTo(20, 6);
  });

  it('puts bottom fixed views and the page number right after the content', () => {
    const top = fixed('top', 15);
    const footer = fixed('bottom', 20);
    const pages = paginate(auto([top, block(40), footer, pageNumber()]));
    expect(pages).toHaveLength(1);
    const [laid] = pages;
    expect(laid!.height).toBeCloseTo(10 + 15 + 40 + 20 + NUMBER_HEIGHT + 10, 6);
    const placed = (node: PdfNode) => laid!.placed.find((p) => p.box.node === node)!;
    expect(placed(top).y).toBeCloseTo(10, 6);
    expect(placed(footer).y).toBeCloseTo(10 + 15 + 40, 6);
    expect(laid!.pageNumber!.y).toBeCloseTo(10 + 15 + 40 + 20, 6);
    expect(laid!.content.h).toBeCloseTo(laid!.height - 20, 6);
  });

  it('starts a sheet of its own height at each page break', () => {
    const pages = paginate(
      auto([
        block(30),
        block(50, { 'break-before': 'page' }),
        block(20, { 'break-after': 'page' }),
        block(5),
      ]),
    );
    expect(pages.map((laid) => laid.height)).toEqual([50, 90, 25]);
    expect(pages.map((laid) => laid.placed.map((placed) => placed.y))).toEqual([
      [10],
      [10, 60],
      [10],
    ]);
  });

  it('ends a sheet at a page break inside a wrapper, with its decoration cut there', () => {
    const wrapper = el('pdf-view', { 'background-color': '#eee', padding: '4' }, [
      block(30),
      block(20, { 'break-before': 'page' }),
    ]);
    const pages = paginate(auto([wrapper]));
    expect(pages.map((laid) => laid.height)).toEqual([10 + 4 + 30 + 10, 10 + 20 + 4 + 10]);
    for (const laid of pages) {
      const piece = laid.decorations[0]!;
      expect(piece.y + piece.box.h).toBeCloseTo(laid.height - 10, 6);
    }
  });

  it('keeps the bottom padding of a wrapper that draws nothing before a page break', () => {
    const wrapper = el('pdf-view', { 'padding-bottom': '6' }, [block(30)]);
    const pages = paginate(auto([wrapper, block(20, { 'break-before': 'page' })]));
    expect(pages.map((laid) => laid.height)).toEqual([10 + 30 + 6 + 10, 10 + 20 + 10]);
  });

  it('drops a bottom margin at a page break, as CSS truncates margins at a forced break', () => {
    const pages = paginate(
      auto([block(30, { 'margin-bottom': '7', 'break-after': 'page' }), block(20)]),
    );
    expect(pages.map((laid) => laid.height)).toEqual([50, 40]);
  });

  it('keeps the bottom margin of a table whose last row splits across sheets', () => {
    const cell = el(
      'pdf-cell',
      {},
      Array.from({ length: 15 }, () => block(1000)),
    );
    const tall = el('pdf-table', { 'margin-bottom': '9' }, [el('pdf-row', {}, [cell])], {
      columns: ['1fr'],
    });
    const pages = paginate(auto([tall]));
    expect(pages.map((laid) => laid.height)).toEqual([10 + 14000 + 10, 10 + 1000 + 9 + 10]);
  });

  it('covers the whole grown sheet with the page background', () => {
    const root = auto([block(30), block(60, { 'break-before': 'page' })], {
      padding: '10',
      'background-color': '#fafafa',
    });
    const pages = paginate(root);
    for (const laid of pages) {
      const decoration = laid.decorations[0]!;
      expect(decoration.box.node).toBe(root);
      expect([decoration.y, decoration.box.w, decoration.box.h]).toEqual([0, 226, laid.height]);
    }
  });

  it('breaks content taller than 14400pt onto more sheets, with one warning', () => {
    const warn = vi.fn<(message: string) => void>();
    const blocks = Array.from({ length: 15 }, () => block(1000));
    const pages = paginate(auto(blocks), warn);
    expect(pages.map((laid) => laid.height)).toEqual([10 + 14000 + 10, 10 + 1000 + 10]);
    expect(warn).toHaveBeenCalledWith(TALLER);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('does not warn when only page breaks start sheets', () => {
    const warn = vi.fn<(message: string) => void>();
    paginate(auto([block(30), block(30, { 'break-before': 'page' })]), warn);
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps a fixed-height page as it was', () => {
    const pages = paginate(page([block(30)], { padding: '10' }, { size: [226, 400] }));
    expect(pages[0]!.height).toBe(400);
  });
});
