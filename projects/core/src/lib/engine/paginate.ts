import { propsOf, type PdfNode } from '../tree/node';
import { layoutBox, pageDpi, type Box, type LayoutContext } from './layout';
import type { TextBlock } from './text';
import { parseLength, type Edges, type Length, type ResolvedStyle } from './style';

export interface PlacedBox {
  readonly box: Box;
  /** Absolute page coordinates of the box's border-box origin; children stay relative to it. */
  readonly x: number;
  readonly y: number;
  /**
   * Page y below which nothing of the box is drawn: a unit taller than the content area, or a
   * piece of a split row, whose absolute boxes are cut at the bottom of the sheet.
   */
  readonly clipBottom?: number;
  /** On a sliced decoration: this piece's top or bottom edge is a page cut, so no border there. */
  readonly sliceTop?: boolean;
  readonly sliceBottom?: boolean;
  /** On a sliced decoration with a gradient: the piece's offset in the whole box and its height. */
  readonly slice?: { readonly offset: number; readonly height: number };
  /**
   * The faded boxes around `box`, outer first; each one's pieces on a sheet are drawn as one
   * group. A faded wrapper piece, text piece, or unit with absolute boxes taken out of it is the
   * last one, with opacity 1 in its own style, so the group around it is its only fade.
   */
  readonly groups?: readonly OpacityGroup[];
}

/** A box with `opacity` below 1, drawn with what it holds as one picture at that opacity. */
export interface OpacityGroup {
  readonly node: PdfNode;
  readonly opacity: number;
}

export interface PageLayout {
  readonly width: number;
  readonly height: number;
  /** The page's content area: the sheet less the page's padding and border. */
  readonly content: {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
  };
  /** Units and repeated header rows, top to bottom. */
  readonly placed: readonly PlacedBox[];
  /** Page and wrapper backgrounds and borders, outer first, drawn before `placed`. */
  readonly decorations: readonly PlacedBox[];
  readonly pageNumber?: {
    readonly box: Box;
    readonly x: number;
    readonly y: number;
    readonly groups?: readonly OpacityGroup[];
  };
}

const MM = 72 / 25.4;
const INCH = 72;

type NamedSize = readonly [name: string, width: number, height: number, unit: number];

/**
 * An ISO-style series in millimetres from its sides, longest first: size N is `sides[N + 1]` wide
 * and `sides[N]` tall, each size being the one before cut in half.
 */
function series(prefix: string, [first, ...rest]: readonly [number, ...number[]]): NamedSize[] {
  const sizes: NamedSize[] = [];
  let height = first;
  for (const width of rest) {
    sizes.push([`${prefix}${String(sizes.length)}`, width, height, MM]);
    height = width;
  }
  return sizes;
}

/** Every named size, portrait, in its own unit. */
const NAMED_SIZES: readonly NamedSize[] = [
  ['4A0', 1682, 2378, MM],
  ['2A0', 1189, 1682, MM],
  ...series('A', [1189, 841, 594, 420, 297, 210, 148, 105, 74, 52, 37, 26]),
  ...series('B', [1414, 1000, 707, 500, 353, 250, 176, 125, 88, 62, 44, 31]),
  ...series('C', [1297, 917, 648, 458, 324, 229, 162, 114, 81, 57, 40, 28]),
  ...series('RA', [1220, 860, 610, 430, 305, 215]),
  ...series('SRA', [1280, 900, 640, 450, 320, 225]),
  ...series('JIS-B', [1456, 1030, 728, 515, 364, 257, 182, 128, 91, 64, 45, 32]),
  ['Letter', 8.5, 11, INCH],
  ['Legal', 8.5, 14, INCH],
  ['Executive', 7.25, 10.5, INCH],
  ['Folio', 8.5, 13, INCH],
  ['Tabloid', 11, 17, INCH],
  // CSS Paged Media's ledger is Tabloid's sheet, portrait; landscape gives the traditional form.
  ['Ledger', 11, 17, INCH],
  ['ID1', 53.98, 85.6, MM],
];

/** Named sizes in points, keyed in lower case; rounded to 2 decimals (A4 is 595.28×841.89). */
const PAGE_SIZES = new Map<string, readonly [number, number]>(
  NAMED_SIZES.map(([name, width, height, unit]) => [
    name.toLowerCase(),
    [Math.round(width * unit * 100) / 100, Math.round(height * unit * 100) / 100],
  ]),
);

// Two positions this close are the same point.
const EPSILON = 0.001;

/**
 * How far past the bottom a box may end and still fit, on a content area `height` tall. Yoga
 * returns float32 positions, and each box in a column can add half a float32 step of rounding:
 * a few hundred boxes that fill the area exactly can end some 60 steps past it. 64 steps
 * (`height / 2^17`) covers that. It stays under 0.01pt up to A3 height and under 0.06pt on 4A0,
 * the largest named size, so a box a tenth of a point too tall still moves on every one.
 */
function fitSlack(height: number): number {
  return Math.max(EPSILON, height * 2 ** -17);
}

/**
 * The tallest sheet a page with an auto height grows to: 200in, the largest page PDF 1.x allows
 * without `/UserUnit`. Content taller than that breaks onto more sheets.
 */
export const AUTO_HEIGHT_LIMIT = 14400;

/**
 * The page's size in points from its `size` and `orientation` props; landscape swaps them,
 * whichever way round the size is. A page with an auto height is `auto`, and as tall as it may
 * grow; landscape has no height to swap with there, so it throws.
 */
export function pageSize(page: PdfNode): { width: number; height: number; auto?: true } {
  const props = propsOf(page);
  const size = props['size'] ?? 'A4';
  const sides = sizeInPoints(size);
  if (!sides) {
    const label = typeof size === 'string' ? size : JSON.stringify(size);
    throw new Error(`ngpdf: unknown page size "${label}" on pdf-page`);
  }
  const [width, height] = sides;
  const landscape = props['orientation'] === 'landscape';
  if (height === 'auto') {
    if (landscape) {
      throw new Error(
        'ngpdf: orientation "landscape" needs a page height; pdf-page has an auto height',
      );
    }
    return { width, height: AUTO_HEIGHT_LIMIT, auto: true };
  }
  return landscape ? { width: height, height: width } : { width, height };
}

/**
 * `[width, height]` from a name, a pair of sides, one side for a square, or the CSS `@page`
 * string of one or two lengths; undefined when it is none of these. Only the height of a pair
 * may be `auto`.
 */
function sizeInPoints(size: unknown): readonly [number, number | 'auto'] | undefined {
  if (typeof size === 'string') {
    const named = PAGE_SIZES.get(size.toLowerCase());
    if (named) return named;
    const lengths = size.trim().split(/\s+/);
    return lengths.length <= 2
      ? sizeInPoints(lengths.length === 1 ? [size, size] : lengths)
      : undefined;
  }
  if (typeof size === 'number') return sizeInPoints([size, size]);
  if (!Array.isArray(size) || size.length !== 2) return undefined;
  const width = sideInPoints(size[0]);
  const height = isAuto(size[1]) ? 'auto' : sideInPoints(size[1]);
  return width !== undefined && height !== undefined ? [width, height] : undefined;
}

function isAuto(side: unknown): boolean {
  return typeof side === 'string' && side.trim().toLowerCase() === 'auto';
}

/** One side: points, or a length in pt, px, in, cm or mm. Undefined unless finite and above 0. */
function sideInPoints(side: unknown): number | undefined {
  let points: unknown = side;
  if (typeof side === 'string') {
    try {
      points = parseLength(side);
    } catch {
      return undefined;
    }
  }
  return typeof points === 'number' && Number.isFinite(points) && points > 0 ? points : undefined;
}

/** A box at its position in the full-height layout of the page content (the flow). */
interface Flowed {
  readonly box: Box;
  /** Relative to the content box's left edge. */
  readonly x: number;
  readonly top: number;
  /** The offsets of the relative boxes above it, which the flow ignores and drawing applies. */
  readonly dx: number;
  readonly dy: number;
}

interface Header {
  readonly rows: readonly Flowed[];
  readonly top: number;
  readonly height: number;
  /**
   * From the header's bottom to the row it is drawn with: the table's row gap in a column table,
   * and minus the header's height in a row table, where the rows sit beside it.
   */
  readonly gap: number;
  /** The faded table and its faded ancestors, around the header rows. */
  readonly groups: readonly OpacityGroup[];
  /** A header row asks for a page break, taken before the first row the header is drawn above. */
  readonly breakBefore: boolean;
}

interface Unit extends Flowed {
  /** The faded wrappers (and page) above the unit, and the unit itself when it is faded. */
  readonly groups: readonly OpacityGroup[];
  readonly bottom: number;
  readonly header: Header | null;
  /** A table body row or a row view that may split across sheets when taller than a page. */
  readonly splits?: true;
  /** A line of a wrapping pdf-page, named so in the warning when it is taller than a page. */
  readonly pageLine?: true;
}

/** A column pdf-view or a table the units were taken from; it covers units first..last. */
interface Wrapper extends Flowed {
  /** The faded wrappers (and page) above this one. */
  readonly groups: readonly OpacityGroup[];
  readonly bottom: number;
  readonly first: number;
  last: number;
}

/** A split text: its line groups are units first..last. */
interface TextRun {
  readonly first: number;
  readonly last: number;
  readonly orphans: number;
  readonly widows: number;
}

/** An absolute box placed apart from the units: its containing block is split across sheets. */
interface Float extends Flowed {
  readonly groups: readonly OpacityGroup[];
}

/**
 * A pdf-note in the flow of a wrapper or the page: never a unit, it goes on the sheet of unit
 * `unit`, the first of the content after it or, when it is the last child, the last of the content
 * before it. -1 when the page has no units.
 */
interface NoteAt extends Flowed {
  readonly unit: number;
}

interface Collected {
  readonly units: Unit[];
  readonly wrappers: Wrapper[];
  readonly texts: TextRun[];
  readonly floats: Float[];
  readonly notes: NoteAt[];
}

const ZERO_EDGES: Edges<Length> = { top: 0, right: 0, bottom: 0, left: 0 };
const NO_BORDER: Edges<number> = { top: 0, right: 0, bottom: 0, left: 0 };

function lengthIn(length: Length, base: number): number {
  if (length === 'auto') return 0;
  return typeof length === 'number' ? length : (length.percent / 100) * base;
}

/** `groups` with the node added when its opacity fades it. */
function within(
  groups: readonly OpacityGroup[],
  node: PdfNode,
  opacity: number,
): readonly OpacityGroup[] {
  return opacity < 1 ? [...groups, { node, opacity }] : groups;
}

/** The box with opacity 1, once its group carries its opacity. */
function opaque(box: Box): Box {
  return box.style.opacity < 1 ? { ...box, style: { ...box.style, opacity: 1 } } : box;
}

/** A `groups` entry only when there is a group. */
function grouped(groups: readonly OpacityGroup[]): { groups?: readonly OpacityGroup[] } {
  return groups.length === 0 ? {} : { groups };
}

function draws(style: ResolvedStyle): boolean {
  const { top, right, bottom, left } = style.borderWidth;
  return (
    style.backgroundColor !== null ||
    style.backgroundImage !== null ||
    top + right + bottom + left > 0
  );
}

function isPageNumber(node: PdfNode): boolean {
  return node.kind === 'element' && node.tag === 'pdf-page-number';
}

function isAbsolute(box: Box): boolean {
  return box.style.position === 'absolute';
}

/** A note in the flow takes no space, so it is never a unit, nor part of one it is not in. */
function isFlowNote(box: Box): boolean {
  return box.node.tag === 'pdf-note' && !isAbsolute(box);
}

/** The index of the last child that is a unit or holds units, or -1. */
function lastInFlow(children: readonly Box[]): number {
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i];
    if (child && !isAbsolute(child) && !isFlowNote(child)) return i;
  }
  return -1;
}

/** Whether the box is the containing block of its absolute descendants. */
function contains(box: Box): boolean {
  return box.style.position !== 'static' || box.style.transform.length > 0;
}

/** The children that take part in the flow: not absolute, and not notes. */
function flowOf(box: Box): Box[] {
  return box.children.filter((child) => !isAbsolute(child) && !isFlowNote(child));
}

/** A row with `flex-wrap`: each of its lines is a unit, so it breaks between them. */
function wrapsLines(box: Box): boolean {
  return box.style.flexDirection === 'row' && box.style.flexWrap !== 'nowrap';
}

/**
 * A column with `flex-wrap` whose children went into more than one column, side by side: a
 * child that starts above the end of the one before it. Cutting between its children would cut
 * through the columns, so it is one unit.
 */
function wrapsColumns(box: Box): boolean {
  if (box.style.flexDirection !== 'column' || box.style.flexWrap === 'nowrap') return false;
  const flow = flowOf(box);
  return flow.some((child, i) => {
    const previous = flow[i - 1];
    return previous !== undefined && child.y < previous.y + previous.h - EPSILON;
  });
}

/**
 * A transformed box is drawn as a whole, so it is never split. A view of absolute boxes only has
 * no flow to split.
 */
function isWrapper(box: Box): boolean {
  const empty = box.children.every((child) => isAbsolute(child) || isFlowNote(child));
  if (box.style.transform.length > 0 || empty) return false;
  return (
    box.node.tag === 'pdf-table' ||
    // A clipping view is one unit: its clip can't be cut across sheets.
    ((box.node.tag === 'pdf-view' || box.node.tag === 'pdf-link') &&
      box.style.overflow === 'visible' &&
      (box.style.flexDirection === 'column' ? !wrapsColumns(box) : wrapsLines(box)))
  );
}

/**
 * The lines of a wrapping row, as runs of its flow children. Yoga does not report them, so a
 * child starts a new line when it starts left of where the child before it ended and lies wholly
 * past the line so far on the cross axis: below it, or above it with `wrap-reverse`. Where the
 * boxes leave it unclear, as with negative margins, two lines stay one, which only means no
 * break between them.
 */
function linesOf(box: Box): Box[][] {
  const reverse = box.style.flexWrap === 'wrap-reverse';
  const lines: Box[][] = [];
  let line: Box[] = [];
  let top = Infinity;
  let bottom = -Infinity;
  for (const child of flowOf(box)) {
    const previous = line.at(-1);
    const past = reverse ? child.y + child.h <= top + EPSILON : child.y >= bottom - EPSILON;
    if (previous && past && child.x < previous.x + previous.w - EPSILON) {
      lines.push(line);
      line = [];
      top = Infinity;
      bottom = -Infinity;
    }
    line.push(child);
    top = Math.min(top, child.y);
    bottom = Math.max(bottom, child.y + child.h);
  }
  if (line.length > 0) lines.push(line);
  return lines;
}

/**
 * One line of a wrapping row as a box: as wide as the row's content box, from the top of its
 * highest child to the bottom of its lowest, holding the line's children. It draws nothing of the
 * row: the row is a wrapper and draws its own background and border, sliced per sheet.
 */
function lineBox(row: Box, line: readonly Box[]): Box {
  const left = row.padding.left + row.border.left;
  const right = row.padding.right + row.border.right;
  const top = Math.min(...line.map((child) => child.y));
  const bottom = Math.max(...line.map((child) => child.y + child.h));
  return {
    node: row.node,
    style: {
      ...row.style,
      flexWrap: 'nowrap',
      position: 'static',
      padding: ZERO_EDGES,
      borderWidth: NO_BORDER,
      backgroundColor: null,
      backgroundImage: null,
      breakBefore: false,
      breakAfter: false,
      keepWithNext: false,
      minPresenceAhead: 0,
      // The row's group, with its background, carries its opacity.
      opacity: 1,
    },
    x: left,
    y: top,
    w: Math.max(0, row.w - left - right),
    h: bottom - top,
    padding: NO_BORDER,
    border: NO_BORDER,
    children: line.map((child) => ({ ...child, x: child.x - left, y: child.y - top })),
  };
}

/**
 * A row view or link, or a line of a wrapping row (a pdf-page's too), which can split across
 * sheets like a table row when it is taller than a page.
 */
function isRowView(box: Box): boolean {
  const tag = box.node.tag;
  return (
    (tag === 'pdf-view' || tag === 'pdf-link' || tag === 'pdf-page') &&
    box.style.flexDirection === 'row' &&
    box.style.flexWrap === 'nowrap'
  );
}

/**
 * A box that may be cut: not kept whole with `break-inside: avoid`, not of a fixed height, and
 * not transformed or clipped: one clip covers the whole box, padding included.
 */
function canBreak(style: ResolvedStyle): boolean {
  return (
    style.breakInside !== 'avoid' &&
    style.height === 'auto' &&
    style.maxHeight === 'auto' &&
    style.transform.length === 0 &&
    style.overflow === 'visible'
  );
}

/**
 * A text that may break between lines: one that can break at all, long enough to leave
 * `orphans` lines before a break and `widows` after it.
 */
function isSplittable(box: Box): boolean {
  const { style, text } = box;
  return text !== undefined && text.lines.length >= style.orphans + style.widows && canBreak(style);
}

/**
 * The line groups a text splits into, as `[first, end)` line ranges: the first `orphans` lines,
 * each line between, and the last `widows` lines. Units are never split, so a page break can only
 * fall where both limits hold.
 */
function lineGroups(count: number, orphans: number, widows: number): [number, number][] {
  const groups: [number, number][] = [[0, orphans]];
  for (let line = orphans; line < count - widows; line++) groups.push([line, line + 1]);
  groups.push([count - widows, count]);
  return groups;
}

function isHeaderRow(node: PdfNode): boolean {
  return propsOf(node)['header'] === true;
}

/**
 * A table's row gap in points. Yoga resolves a percentage against the content height when that
 * height is definite, and against a smaller one while it sizes an auto height. The distance
 * between the first two rows (rows in a table have no margin) is the gap plus any space
 * `justify-content` adds, so the smaller of the two is the gap Yoga used.
 */
function rowGapOf(table: Box): number {
  const gap = table.style.rowGap;
  if (typeof gap === 'number') return gap;
  const [a, b] = table.children.filter((child) => !isFlowNote(child) && !isAbsolute(child));
  if (!a || !b) return 0;
  const { padding, border } = table;
  const content = table.h - padding.top - padding.bottom - border.top - border.bottom;
  return Math.min(b.y - (a.y + a.h), (gap.percent / 100) * content);
}

/**
 * Whether a table's header can go on a page with its first row. A row that does not fit under
 * the header but fits a page alone, and can't split below it, would go to a page of its own
 * without it. `trail` is the bottom of the wrappers that close with the row, kept below its last
 * piece as when it is placed.
 */
function sharesPage(
  height: number,
  gap: number,
  first: Box | undefined,
  maxHeader: number,
  trail: number,
): boolean {
  if (!first) return true;
  const slack = fitSlack(maxHeader);
  if (height + gap + first.h <= maxHeader + slack || first.h > maxHeader + slack) return true;
  const cells =
    first.node.tag === 'pdf-row' && canBreak(first.style) ? splitCells(first, maxHeader) : null;
  return !!cells && splitsBelow(first, cells, maxHeader - height - gap, trail, slack);
}

/**
 * Units in flow order, and the wrappers they came from in pre-order (outer first). A header
 * taller than `maxHeader` (the content area), or one that can't go on a page with the table's
 * first row, is not repeated: its rows become plain units.
 */
function collectUnits(
  content: Box,
  maxHeader: number,
  pageGroups: readonly OpacityGroup[],
  warn: (message: string) => void,
): Collected {
  const units: Unit[] = [];
  const wrappers: Wrapper[] = [];
  const texts: TextRun[] = [];
  const floats: Float[] = [];
  const notes: NoteAt[] = [];

  // Called in place of visiting the note, so `units.length` is the index of the next unit.
  const noteAt = (note: Flowed, before: boolean): void => {
    notes.push({ ...note, unit: before ? units.length : units.length - 1 });
  };

  /**
   * The unit's box without the absolute boxes whose containing block is outside it, which go to
   * `floats`: they are placed with the flow, not with the unit. Walks each unit once.
   */
  const detach = (box: Box, at: Float, contained: boolean): Box => {
    if (contained || box.children.length === 0) return box;
    // A box with a shift is relative and contains its absolute boxes, so none adds to dx or dy.
    const inside: Float = { ...at, box, groups: within(at.groups, box.node, box.style.opacity) };
    let changed = false;
    const kept: Box[] = [];
    for (const child of box.children) {
      const childAt = { ...inside, box: child, x: at.x + child.x, top: at.top + child.y };
      if (isAbsolute(child)) {
        floats.push(childAt);
        changed = true;
        continue;
      }
      const next = detach(child, childAt, contains(child));
      changed ||= next !== child;
      kept.push(next);
    }
    return changed ? { ...box, children: kept } : box;
  };

  const visit = (
    box: Box,
    x: number,
    top: number,
    header: Header | null,
    groups: readonly OpacityGroup[],
    dx: number,
    dy: number,
    inTable = false,
    closing?: number,
  ): void => {
    if (box.text && isSplittable(box)) {
      visitText(box, box.text, x, top, header, groups, dx, dy);
      return;
    }
    if (!isWrapper(box)) {
      const own = detach(box, { box, x, top, groups, dx, dy }, contains(box));
      // A header row that is not repeated stays whole, like one that is. A row view, or a line of
      // a wrapping row, splits like a body row, its flow children as the cells.
      const splits = inTable
        ? box.node.tag === 'pdf-row' && !isHeaderRow(box.node)
        : isRowView(box);
      // A faded unit that lost absolute boxes to the flow gets its group here, so the group also
      // holds them; any other draws its own group, inside its transform.
      const taken = own !== box;
      units.push({
        box: taken ? opaque(own) : own,
        x,
        top,
        bottom: top + box.h,
        header,
        groups: taken ? within(groups, box.node, box.style.opacity) : groups,
        dx,
        dy,
        ...(splits && canBreak(box.style) && { splits }),
      });
      return;
    }
    const wrapper: Wrapper = {
      box,
      x,
      top,
      dx,
      dy,
      groups,
      bottom: top + box.h,
      first: units.length,
      last: 0,
    };
    const inside = within(groups, box.node, box.style.opacity);
    const innerDx = dx + (box.shift?.x ?? 0);
    const innerDy = dy + (box.shift?.y ?? 0);
    wrappers.push(wrapper);
    let children = box.children;
    let childHeader = header;
    if (box.node.tag === 'pdf-table') {
      const isHeader = (child: Box): boolean => isHeaderRow(child.node);
      const body = children.filter((child) => !isHeader(child));
      // A table of header rows only has nothing to repeat over: its rows are plain units.
      if (body.length > 0 && body.length < children.length) {
        const rows = children.filter(isHeader).map((child) => ({
          box: child,
          x: x + child.x,
          top: top + child.y,
          dx: innerDx,
          dy: innerDy,
        }));
        const headerTop = Math.min(...rows.map((r) => r.top));
        const headerBottom = Math.max(...rows.map((r) => r.top + r.box.h));
        const height = headerBottom - headerTop;
        const first = body.find((child) => !isFlowNote(child) && !isAbsolute(child));
        // A first row that is also the last closes the table, and the wrappers that close with it.
        const end = closing ?? top + box.h;
        const trail =
          first && first === body[lastInFlow(body)]
            ? Math.max(0, end - (top + first.y + first.h))
            : 0;
        const gap = box.style.flexDirection === 'column' ? rowGapOf(box) : -height;
        let repeats = height <= maxHeader + fitSlack(maxHeader);
        if (!repeats) {
          warn('ngpdf: pdf-table header rows are taller than a page and are not repeated');
        } else if (!sharesPage(height, gap, first, maxHeader, trail)) {
          // Repeated, it would be left off the first row's page, and off every page when no row
          // fits under it.
          warn(
            'ngpdf: pdf-table header rows do not fit on a page with the first row and are not repeated',
          );
          repeats = false;
        }
        if (repeats) {
          childHeader = {
            rows,
            top: headerTop,
            height,
            gap,
            groups: inside,
            breakBefore: rows.some((r) => asksForBreak(r.box)),
          };
          children = body;
        }
      }
    }
    if (wrapsLines(box)) {
      visitLines(box, x, top, childHeader, inside, innerDx, innerDy);
      wrapper.last = units.length - 1;
      return;
    }
    const last = lastInFlow(children);
    for (const [i, child] of children.entries()) {
      const [childX, childTop] = [x + child.x, top + child.y];
      if (isFlowNote(child)) {
        noteAt({ box: child, x: childX, top: childTop, dx: innerDx, dy: innerDy }, i < last);
      } else if (isAbsolute(child)) {
        floats.push({
          box: child,
          x: childX,
          top: childTop,
          groups: inside,
          dx: innerDx,
          dy: innerDy,
        });
      } else {
        const inTable = box.node.tag === 'pdf-table';
        // The bottom of the outermost wrapper that closes with the last child.
        const closes = i === last ? (closing ?? top + box.h) : undefined;
        visit(child, childX, childTop, childHeader, inside, innerDx, innerDy, inTable, closes);
      }
    }
    wrapper.last = units.length - 1;
  };

  // A wrapping row's units are its lines, top to bottom. A note goes with the line of the next flow child, or
  // with the last line when none follows; absolute children are placed with the flow.
  const visitLines = (
    box: Box,
    x: number,
    top: number,
    header: Header | null,
    groups: readonly OpacityGroup[],
    dx: number,
    dy: number,
  ): void => {
    // Lines go on the sheets top to bottom: with wrap-reverse, the first line is the lowest.
    const lines = linesOf(box);
    if (box.style.flexWrap === 'wrap-reverse') lines.reverse();
    const lineOf = new Map<Box, number>();
    lines.forEach((line, i) => {
      for (const child of line) lineOf.set(child, i);
    });
    const base = units.length;
    // A note after the last flow child goes with that child's line: the lowest one, or the top
    // one with wrap-reverse. With no line at all, -1 as on a page with no units.
    const lastChild = flowOf(box).at(-1);
    let next = (lastChild && lineOf.get(lastChild)) ?? lines.length - 1;
    const after: number[] = [];
    for (let i = box.children.length - 1; i >= 0; i--) {
      after[i] = next;
      next = lineOf.get(at(box.children, i)) ?? next;
    }
    for (const [i, child] of box.children.entries()) {
      const flowed = { box: child, x: x + child.x, top: top + child.y, dx, dy };
      if (isFlowNote(child)) notes.push({ ...flowed, unit: base + at(after, i) });
      else if (isAbsolute(child)) floats.push({ ...flowed, groups });
    }
    for (const line of lines) {
      const unit = lineBox(box, line);
      visit(unit, x + unit.x, top + unit.y, header, groups, dx, dy);
      // A line is one unit; a page's line is named as such when it is too tall.
      const index = units.length - 1;
      if (box.node.tag === 'pdf-page') units[index] = { ...at(units, index), pageLine: true };
    }
  };

  // A splittable text is a wrapper whose units are its line groups. The wrapper keeps the text's
  // background and border, sliced per page like a column view's; each piece draws only its lines.
  const visitText = (
    box: Box,
    text: TextBlock,
    x: number,
    top: number,
    header: Header | null,
    groups: readonly OpacityGroup[],
    dx: number,
    dy: number,
  ): void => {
    const { node, style: boxStyle, w, h, padding, border } = box;
    const decoration: Box = {
      node,
      style: boxStyle,
      x: box.x,
      y: box.y,
      w,
      h,
      padding,
      border,
      ...(box.shift && { shift: box.shift }),
      children: [],
    };
    const wrapper: Wrapper = {
      box: decoration,
      x,
      top,
      dx,
      dy,
      groups,
      bottom: top + box.h,
      first: units.length,
      last: 0,
    };
    wrappers.push(wrapper);
    const pieceGroups = within(groups, node, boxStyle.opacity);
    const left = box.padding.left + box.border.left;
    const right = box.padding.right + box.border.right;
    const inner = top + box.padding.top + box.border.top;
    const style: ResolvedStyle = {
      ...box.style,
      padding: ZERO_EDGES,
      borderWidth: NO_BORDER,
      backgroundColor: null,
      backgroundImage: null,
      breakBefore: false,
      breakAfter: false,
      keepWithNext: false,
      minPresenceAhead: 0,
      // The text's group, with its background, carries its opacity.
      opacity: 1,
    };
    for (const [first, end] of lineGroups(text.lines.length, box.style.orphans, box.style.widows)) {
      const lines = text.lines.slice(first, end);
      const start = lines[0]?.y ?? 0;
      const last = lines[lines.length - 1];
      const h = last ? last.y + last.height - start : 0;
      const piece: Box = {
        ...box,
        style,
        x: 0,
        y: 0,
        w: Math.max(0, box.w - left - right),
        h,
        padding: NO_BORDER,
        border: NO_BORDER,
        text: { ...text, lines: lines.map((line) => ({ ...line, y: line.y - start })), height: h },
        children: [],
      };
      units.push({
        box: piece,
        x: x + left,
        top: inner + start,
        bottom: inner + start + h,
        header,
        groups: pieceGroups,
        dx,
        dy,
      });
    }
    wrapper.last = units.length - 1;
    texts.push({
      first: wrapper.first,
      last: wrapper.last,
      orphans: box.style.orphans,
      widows: box.style.widows,
    });
  };

  if (wrapsLines(content)) {
    visitLines(content, 0, 0, null, pageGroups, 0, 0);
  } else if (content.style.flexDirection === 'row') {
    // The unit is the content box itself, in the page's group like the rest of the sheet.
    units.push({
      box: content,
      x: 0,
      top: 0,
      dx: 0,
      dy: 0,
      bottom: content.h,
      header: null,
      groups: pageGroups,
    });
  } else {
    const last = lastInFlow(content.children);
    for (const [i, child] of content.children.entries()) {
      if (isFlowNote(child)) {
        noteAt({ box: child, x: child.x, top: child.y, dx: 0, dy: 0 }, i < last);
      } else if (isAbsolute(child)) {
        floats.push({ box: child, x: child.x, top: child.y, groups: pageGroups, dx: 0, dy: 0 });
      } else {
        visit(child, child.x, child.y, null, pageGroups, 0, 0);
      }
    }
  }
  return { units, wrappers, texts, floats, notes };
}

interface PageFrame {
  readonly width: number;
  readonly height: number;
  /** The height is `auto`: each sheet is cut to its content, up to `height`. */
  readonly auto: boolean;
  readonly left: number;
  readonly top: number;
  readonly contentWidth: number;
  /** Bottom of the content area above the page number's reserved height. */
  readonly bottom: number;
}

function frameOf(
  page: PdfNode,
  style: ResolvedStyle,
): Omit<PageFrame, 'bottom'> & {
  readonly innerBottom: number;
} {
  const { width, height, auto } = pageSize(page);
  const pad = (side: keyof Edges<Length>): number =>
    lengthIn(style.padding[side], width) + style.borderWidth[side];
  return {
    width,
    height,
    auto: auto === true,
    left: pad('left'),
    top: pad('top'),
    contentWidth: Math.max(0, width - pad('left') - pad('right')),
    innerBottom: height - pad('bottom'),
  };
}

/** Whether the node or an ancestor sets `text-align`; the page number is right-aligned if not. */
function setsTextAlign(node: PdfNode): boolean {
  for (let current: PdfNode | null = node; current; current = current.parent) {
    if (current.rawStyle['text-align'] !== undefined) return true;
  }
  return false;
}

function fixedSide(node: PdfNode): 'top' | 'bottom' | undefined {
  if (node.kind !== 'element' || node.tag !== 'pdf-view') return undefined;
  const side = propsOf(node)['fixed'];
  return side === 'top' || side === 'bottom' ? side : undefined;
}

/** Whether a fixed pdf-view sits anywhere below the page's direct children. */
function hasNestedFixed(page: PdfNode): boolean {
  const below = (node: PdfNode): boolean =>
    node.children.some((child) => fixedSide(child) !== undefined || below(child));
  return page.children.some((child) => below(child));
}

/** The page number box: content-wide, one line of its font high unless sized, right-aligned. */
function measurePageNumber(
  node: PdfNode,
  styles: ReadonlyMap<PdfNode, ResolvedStyle>,
  width: number,
  ctx: LayoutContext,
): Box {
  const laid = layoutBox(node, styles, width, ctx);
  let style = laid.style;
  if (!setsTextAlign(node)) style = { ...style, textAlign: 'right' };
  let h = laid.h;
  if (style.height === 'auto') {
    const insets =
      lengthIn(style.padding.top, width) +
      lengthIn(style.padding.bottom, width) +
      style.borderWidth.top +
      style.borderWidth.bottom;
    h = Math.max(h, insets + style.fontSize * style.lineHeight);
  }
  return { ...laid, style, h, children: [] };
}

interface PageBuilder {
  readonly placed: PlacedBox[];
  /** Page y of the lowest box placed from the flow, for a page with an auto height. */
  end: number;
  readonly decorations: PlacedBox[];
  readonly headers: Set<Header>;
  units: number;
  /** Index of the last unit placed on this page. */
  lastUnit: number;
}

/** Where a unit went: its page, and page y minus flow y for it and for its header. */
interface Placement {
  readonly unit: Unit;
  readonly page: number;
  readonly unitShift: number;
  readonly leadShift: number;
  /** A split row: its sheet pieces in order, each with page y minus flow y from its flow top. */
  readonly pieces?: readonly {
    readonly page: number;
    readonly flowTop: number;
    readonly shift: number;
    /** Page y of the piece's bottom. */
    readonly bottom: number;
  }[];
}

/** Where a unit and its repeated header go on the current sheet. */
interface Plan {
  readonly header: Header | null;
  readonly leadFlow: number;
  readonly leadTop: number;
  readonly top: number;
}

/**
 * Where the header drawn with a unit ends. Above the unit in a column table, but beside it in a
 * row table, where a header taller than the unit can reach lower.
 */
function headerBottom(plan: Plan): number {
  return plan.header ? plan.leadTop + plan.header.height : -Infinity;
}

/** An absolute box asks for no break: it is never a unit. */
function inFlow(box: Box): readonly Box[] {
  return box.children.some(isAbsolute) ? box.children.filter((c) => !isAbsolute(c)) : box.children;
}

/**
 * A unit is never split, so a break asked for anywhere inside it (a cell of a table row, a
 * text in a row view) breaks before the whole unit.
 */
function asksForBreak(box: Box): boolean {
  return box.style.breakBefore || inFlow(box).some(asksForBreak);
}

/** Like `asksForBreak`, for a break after the whole unit. */
function asksForBreakAfter(box: Box): boolean {
  return box.style.breakAfter || inFlow(box).some(asksForBreakAfter);
}

/** Like `asksForBreakAfter`, for `break-after: avoid`. */
function asksToKeepWithNext(box: Box): boolean {
  return box.style.keepWithNext || inFlow(box).some(asksToKeepWithNext);
}

/**
 * The most room a unit asks for below it with `min-presence-ahead`, its own or that of an element
 * inside it (a cell of a row). A header row's value is ignored.
 */
function presenceOf(box: Box): number {
  if (isHeaderRow(box.node)) return 0;
  return Math.max(box.style.minPresenceAhead, ...inFlow(box).map(presenceOf));
}

/** What a unit taller than a page is called in the warning. */
function nameOf(flowed: Flowed): string {
  const { node } = flowed.box;
  if ('pageLine' in flowed && flowed.pageLine) return `a wrapped line of ${node.tag}`;
  return isHeaderRow(node) ? `${node.tag} header` : node.tag;
}

function at<T>(list: readonly T[], index: number): T {
  const item = list[index];
  if (item === undefined) throw new Error(`ngpdf: pagination lost unit ${String(index)}`);
  return item;
}

/** A cell of a row split across sheets, drawn from its top. */
interface SplitCell {
  readonly box: Box;
  /** Cell y's where a piece may end and the next one start, ascending, between 0 and `end`. */
  readonly breaks: readonly number[];
  /** The bottom of its content, with its bottom padding and border. */
  readonly end: number;
}

/** One sheet's piece of a split row: where each cell's piece starts and stops, in cell y. */
interface RowPiece {
  readonly first: boolean;
  readonly last: boolean;
  readonly h: number;
  readonly starts: readonly number[];
  readonly stops: readonly number[];
}

/**
 * A view, link or cell whose children may go on different sheets. Like a kept wrapper on the
 * page, one with `break-inside: avoid` that is taller than a page breaks anyway.
 */
function breaksBetween(box: Box, pageHeight: number): boolean {
  const { style } = box;
  const tag = box.node.tag;
  const kept = style.breakInside === 'avoid' && box.h <= pageHeight + fitSlack(pageHeight);
  return (
    (tag === 'pdf-view' || tag === 'pdf-link' || tag === 'pdf-cell') &&
    style.flexDirection === 'column' &&
    !wrapsColumns(box) &&
    !kept &&
    canBreak({ ...style, breakInside: 'auto' })
  );
}

/**
 * The cell y's inside `box` (at cell y `top`) where a piece may end: between two lines of a text
 * and between two children of a column view. Orphans and widows don't apply in a cell.
 */
function collectBreaks(box: Box, top: number, pageHeight: number, out: number[]): void {
  if (box.text) {
    if (!canBreak(box.style)) return;
    const inner = top + box.padding.top + box.border.top;
    for (let i = 1; i < box.text.lines.length; i++) out.push(inner + at(box.text.lines, i).y);
    return;
  }
  if (!breaksBetween(box, pageHeight)) return;
  inFlow(box).forEach((child, i) => {
    if (i > 0) out.push(top + child.y);
    collectBreaks(child, top + child.y, pageHeight, out);
  });
}

/** An image, canvas or SVG: drawn to fill its box, so all of it is content. */
function isPicture(box: Box): boolean {
  const tag = box.node.tag;
  return box.image !== undefined || tag === 'pdf-canvas' || tag === 'pdf-svg';
}

/**
 * The bottom of a box's content, in its own y, as if it were not stretched: a row stretches its
 * children to its height, and a split row draws each piece only as tall as its content needs.
 */
function contentEnd(box: Box): number {
  const { style, padding, border } = box;
  if (style.height !== 'auto' || isPicture(box)) return box.h;
  const top = padding.top + border.top;
  const bottom = padding.bottom + border.bottom;
  const inner = box.text
    ? top + box.text.height
    : inFlow(box).reduce((end, child) => Math.max(end, child.y + contentEnd(child)), top);
  return Math.min(box.h, inner + bottom);
}

/**
 * A flow child of a row view as a cell of a split row: in a column box of its own, as tall as the
 * row's content box and drawing nothing, where it keeps its place in the row.
 */
function rowViewCell(row: Box, child: Box, pageHeight: number): SplitCell {
  const insetTop = row.padding.top + row.border.top;
  const above = child.y - insetTop;
  const box: Box = {
    node: row.node,
    style: {
      ...row.style,
      flexDirection: 'column',
      position: 'static',
      padding: ZERO_EDGES,
      borderWidth: NO_BORDER,
      backgroundColor: null,
      backgroundImage: null,
      breakBefore: false,
      breakAfter: false,
      breakInside: 'auto',
      keepWithNext: false,
      minPresenceAhead: 0,
      // The row carries its own opacity.
      opacity: 1,
    },
    x: child.x,
    y: insetTop,
    w: child.w,
    h: Math.max(0, row.h - insetTop - row.padding.bottom - row.border.bottom),
    padding: NO_BORDER,
    border: NO_BORDER,
    children: [{ ...child, x: 0, y: above }],
  };
  const end = above + contentEnd(child);
  const found: number[] = [];
  collectBreaks(child, above, pageHeight, found);
  const breaks = [...new Set(found)]
    .filter((y) => y > EPSILON && y < end - EPSILON)
    .sort((a, b) => a - b);
  return { box, breaks, end };
}

/**
 * The cells of a row taller than a page, ready to split; null when none of them can break. A
 * cell's content pushed down by `justify-content` is moved back to its top: each piece is drawn
 * from the top. A row view's cells are its flow children (`rowViewCell`).
 */
function splitCells(row: Box, pageHeight: number): SplitCell[] | null {
  const cells = inFlow(row).map((cell): SplitCell => {
    if (row.node.tag !== 'pdf-row') return rowViewCell(row, cell, pageHeight);
    const inset = cell.padding.top + cell.border.top;
    const flow = inFlow(cell);
    const lead = Math.max(0, (flow[0]?.y ?? inset) - inset);
    const box: Box =
      lead > 0
        ? {
            ...cell,
            children: cell.children.map((c) => (isAbsolute(c) ? c : { ...c, y: c.y - lead })),
          }
        : cell;
    const contentBottom = flow.reduce((bottom, c) => Math.max(bottom, c.y + c.h - lead), inset);
    const end =
      cell.style.height !== 'auto' || cell.text
        ? cell.h
        : Math.min(cell.h, contentBottom + cell.padding.bottom + cell.border.bottom);
    const found: number[] = [];
    collectBreaks(box, 0, pageHeight, found);
    const breaks = [...new Set(found)]
      .filter((y) => y > EPSILON && y < end - EPSILON)
      .sort((a, b) => a - b);
    return { box, breaks, end };
  });
  return cells.some((cell) => cell.breaks.length > 0) ? cells : null;
}

/**
 * Whether a row's cells split into pieces with `room` points below the header on every sheet,
 * none of them cut at the bottom: the row needs no sheet but the first piece's to start on.
 * `reserve` is kept below the cells that end on a piece, besides the row's bottom inset.
 */
function splitsBelow(
  row: Box,
  cells: readonly SplitCell[],
  room: number,
  reserve: number,
  slack: number,
): boolean {
  const insetTop = row.padding.top + row.border.top;
  const below = reserve + row.padding.bottom + row.border.bottom;
  let starts: readonly number[] = cells.map(() => 0);
  for (let space = room - insetTop; ; space = room) {
    const stops = nextStops(cells, starts, space, below, slack, false);
    if (!stops) return false;
    if (cells.every((cell, i) => at(stops, i) >= cell.end - EPSILON)) return true;
    starts = stops;
  }
}

/** The index of the first item above `value` in an ascending list, or its length. */
function firstAbove(list: readonly number[], value: number): number {
  let [lo, hi] = [0, list.length];
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (at(list, mid) > value) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * Where each cell's next piece stops, from `starts`, with `room` points for the cells. A cell
 * stops at its last break that fits; one that ends here also needs `reserve` below it. When a
 * cell with content left has no break that fits, the piece is null, unless `force` makes the cell
 * take its next piece anyway, to be cut at the bottom of the sheet.
 */
function nextStops(
  cells: readonly SplitCell[],
  starts: readonly number[],
  room: number,
  reserve: number,
  slack: number,
  force: true,
): number[];
function nextStops(
  cells: readonly SplitCell[],
  starts: readonly number[],
  room: number,
  reserve: number,
  slack: number,
  force: boolean,
): number[] | null;
function nextStops(
  cells: readonly SplitCell[],
  starts: readonly number[],
  room: number,
  reserve: number,
  slack: number,
  force: boolean,
): number[] | null {
  const stops: number[] = [];
  for (const [i, cell] of cells.entries()) {
    const start = at(starts, i);
    const limit = start + room + slack;
    if (start >= cell.end - EPSILON) {
      stops.push(start);
    } else if (cell.end + reserve <= limit) {
      stops.push(cell.end);
    } else {
      const fits = firstAbove(cell.breaks, limit) - 1;
      const next = firstAbove(cell.breaks, start + EPSILON);
      if (fits >= next) stops.push(at(cell.breaks, fits));
      else if (force) stops.push(cell.breaks[next] ?? cell.end);
      else return null;
    }
  }
  return stops;
}

/**
 * Marks a piece of a box cut by a sheet break: no border on the cut edges, and its anchor only on
 * the piece with its top.
 */
function cutPiece(
  box: Box,
  top: boolean,
  bottom: boolean,
  slice: { readonly offset: number; readonly height: number },
): Box {
  if (!top && !bottom) return box;
  const { anchor, ...rest } = box;
  return {
    ...(top || anchor === undefined ? rest : { ...rest, anchor }),
    cut: { top, bottom, ...(box.style.backgroundImage !== null && { slice }) },
  };
}

/**
 * The children of `box` (at cell y `top`) with a part in [from, to), placed in its piece that
 * starts at cell y `pieceTop`. `last` marks the piece that ends the cell.
 */
function sliceChildren(
  box: Box,
  top: number,
  pieceTop: number,
  from: number,
  to: number,
  last: boolean,
): Box[] {
  const kept: Box[] = [];
  for (const child of box.children) {
    const piece = sliceBox(child, top + child.y, pieceTop, from, to, last);
    if (piece) kept.push(piece);
  }
  return kept;
}

/**
 * The part of `box` (at cell y `top`) in [from, to), placed in a parent piece that starts at cell
 * y `parentTop`. A box across a cut is a text, cut between its lines, or a view, cut between its
 * children; everything else, and an absolute box, goes whole with the piece its top lands in. So
 * a note at a cut goes with the content after it. A box with its top at the very end of the cell,
 * such as a note that is its last child, goes on the piece that ends the cell.
 */
function sliceBox(
  box: Box,
  top: number,
  parentTop: number,
  from: number,
  to: number,
  last: boolean,
): Box | null {
  const bottom = top + box.h;
  const cutTop = top < from - EPSILON;
  const cutBottom = bottom > to + EPSILON;
  const atEnd = last && top <= to + EPSILON;
  const whole = top >= from - EPSILON && (top < to - EPSILON || atEnd);
  const across =
    (cutTop || cutBottom) &&
    !isAbsolute(box) &&
    (box.text !== undefined || box.children.length > 0) &&
    top < to - EPSILON &&
    bottom > from + EPSILON;
  if (!across) return whole ? { ...box, y: top - parentTop } : null;
  const pieceTop = Math.max(top, from);
  const piece: Box = { ...box, y: pieceTop - parentTop, h: Math.min(bottom, to) - pieceTop };
  const slice = { offset: pieceTop - top, height: box.h };
  if (box.text) {
    const inner = box.padding.top + box.border.top;
    const lines = box.text.lines.filter((line) => {
      const lineTop = top + inner + line.y;
      return lineTop >= from - EPSILON && lineTop < to - EPSILON;
    });
    const moved = lines.map((line) => ({ ...line, y: top + line.y - pieceTop }));
    return cutPiece({ ...piece, text: { ...box.text, lines: moved } }, cutTop, cutBottom, slice);
  }
  const children = sliceChildren(box, top, pieceTop, from, to, last);
  return cutPiece({ ...piece, children }, cutTop, cutBottom, slice);
}

/**
 * A row view's child that the row stretched to its bottom fills each piece, as a table cell does:
 * its background and side borders run down the piece, with its bottom border on the last one. A
 * child with nothing to slice, such as an empty bar, gets a piece of its own on every sheet.
 */
function stretch(
  content: Box[],
  child: Box,
  height: number,
  pieceHeight: number,
  piece: RowPiece,
  slice: { readonly offset: number; readonly height: number },
): void {
  if (child.y + child.h < height - EPSILON) return;
  const empty = !child.text && !isPicture(child);
  const part =
    content[0] ??
    (empty && child.children.every(isAbsolute) ? { ...child, y: 0, children: [] } : undefined);
  if (!part) return;
  const { anchor, ...rest } = part;
  const cut = {
    top: !piece.first,
    bottom: !piece.last,
    ...(part.style.backgroundImage !== null && { slice }),
  };
  content[0] = {
    ...(piece.first && anchor !== undefined ? { ...rest, anchor } : rest),
    h: pieceHeight - part.y,
    ...((cut.top || cut.bottom) && { cut }),
  };
}

/**
 * A split row's piece: its cells all as tall as the piece, each holding its own part. The row's
 * own absolute boxes go on the piece their top lands in: the piece covers row y's from `from` to
 * the next piece's `from`, `to`.
 */
function rowPieceBox(
  row: Box,
  cells: readonly SplitCell[],
  piece: RowPiece,
  offset: number,
  height: number,
  range: { readonly from: number; readonly to: number },
): Box {
  const insetTop = row.padding.top + row.border.top;
  const insetBottom = row.padding.bottom + row.border.bottom;
  const y = piece.first ? insetTop : 0;
  const h = piece.h - y - (piece.last ? insetBottom : 0);
  const slice = {
    offset: Math.max(0, offset - insetTop),
    height: Math.max(0, height - insetTop - insetBottom),
  };
  const children = cells.map((cell, i) => {
    const from = at(piece.starts, i);
    const to = at(piece.stops, i);
    const pieceTop = piece.first ? 0 : from;
    // The piece that reaches the cell's end; later ones hold nothing of it.
    const ends = to >= cell.end - EPSILON && (piece.first || from < cell.end - EPSILON);
    const content = sliceChildren(cell.box, 0, pieceTop, from, to, ends);
    if (row.node.tag !== 'pdf-row') {
      stretch(content, at(cell.box.children, 0), cell.box.h, h, piece, slice);
    }
    return cutPiece({ ...cell.box, y, h, children: content }, !piece.first, !piece.last, slice);
  });
  for (const child of row.children) {
    const lands =
      (piece.first || child.y >= range.from - EPSILON) &&
      (piece.last || child.y < range.to - EPSILON);
    if (isAbsolute(child) && lands) children.push({ ...child, y: child.y - range.from });
  }
  const { anchor, ...rest } = row;
  return {
    ...(piece.first && anchor !== undefined ? { ...rest, anchor } : rest),
    h: piece.h,
    children,
  };
}

/**
 * The width a fixed view is laid out at: its own `width` (a percent is of the page's content
 * width), or else the content width less its margins, with an `auto` margin as 0.
 */
export function fixedViewWidth(
  page: PdfNode,
  pageStyle: ResolvedStyle,
  viewStyle: ResolvedStyle | undefined,
): number {
  const { contentWidth } = frameOf(page, pageStyle);
  if (viewStyle && viewStyle.width !== 'auto') return lengthIn(viewStyle.width, contentWidth);
  const margin = viewStyle?.margin ?? ZERO_EDGES;
  const side = (edge: 'left' | 'right'): number => lengthIn(margin[edge], contentWidth);
  return Math.max(0, contentWidth - side('left') - side('right'));
}

/**
 * How far a fixed view `width` wide starts from the content's left edge. As in CSS, `auto` side
 * margins take the room the view and its other margins leave: both share it, one takes it all.
 */
function fixedViewLeft(margin: Edges<Length>, width: number, contentWidth: number): number {
  const left = lengthIn(margin.left, contentWidth);
  const free = Math.max(0, contentWidth - width - left - lengthIn(margin.right, contentWidth));
  if (margin.left !== 'auto') return left;
  return margin.right === 'auto' ? free / 2 : free;
}

/**
 * Breaks one pdf-page's content into pages. The content is laid out once at the content width
 * with unbounded height; units keep the vertical offsets between them from that layout, and a
 * unit moved to a new page starts at the content top (after the padding and border of the
 * wrappers that open with it). A unit is never split, except a table row or a row view taller
 * than a page, which goes in pieces, one per sheet.
 */
export function paginatePage(
  page: PdfNode,
  styles: ReadonlyMap<PdfNode, ResolvedStyle>,
  ctx: LayoutContext,
): PageLayout[] {
  const warn = (message: string): void => ctx.warn?.(message);
  const pageStyle = styles.get(page);
  if (!pageStyle) throw new Error('ngpdf: no resolved style for <pdf-page>');
  const base = frameOf(page, pageStyle);
  // Checked here too, so a bad dpi throws on a page without images.
  pageDpi(page);
  // A faded page is one group per sheet, with everything on it.
  const pageGroups = within([], page, pageStyle.opacity);

  const numberNode = page.children.find(isPageNumber);
  const numberBox = numberNode
    ? measurePageNumber(numberNode, styles, base.contentWidth, ctx)
    : undefined;
  const numberTop = base.innerBottom - (numberBox?.h ?? 0);
  const pageNumber = numberBox && {
    box: numberBox,
    x: base.left,
    y: numberTop,
    ...grouped(pageGroups),
  };

  // Fixed views are laid out once and drawn on every sheet; the flow gets the space between them.
  if (hasNestedFixed(page)) warn('ngpdf: a fixed pdf-view must be a direct child of pdf-page');
  const fixedViews: PlacedBox[] = [];
  const fixedBox = (node: PdfNode): { box: Box; top: number; bottom: number; left: number } => {
    const margin = styles.get(node)?.margin ?? ZERO_EDGES;
    const side = (edge: keyof Edges<Length>): number => lengthIn(margin[edge], base.contentWidth);
    const width = fixedViewWidth(page, pageStyle, styles.get(node));
    const box = layoutBox(node, styles, width, ctx);
    return {
      box: { ...box, x: 0, y: 0 },
      top: side('top'),
      bottom: side('bottom'),
      left: fixedViewLeft(margin, box.w, base.contentWidth),
    };
  };
  let top = base.top;
  for (const node of page.children.filter((child) => fixedSide(child) === 'top')) {
    const view = fixedBox(node);
    const y = top + view.top;
    fixedViews.push({ box: view.box, x: base.left + view.left, y, ...grouped(pageGroups) });
    top = y + view.box.h + view.bottom;
  }
  let bottom = numberTop;
  const bottoms: PlacedBox[] = [];
  for (const node of page.children.filter((child) => fixedSide(child) === 'bottom').reverse()) {
    const view = fixedBox(node);
    const y = bottom - view.bottom - view.box.h;
    bottoms.unshift({ box: view.box, x: base.left + view.left, y, ...grouped(pageGroups) });
    bottom = y - view.top;
  }
  fixedViews.push(...bottoms);
  if (bottom - top <= EPSILON)
    throw new Error('ngpdf: fixed views leave no room for content on pdf-page');
  const frame: PageFrame = { ...base, top, bottom };

  // The content without the page number and fixed views, laid out at the content width.
  const content: PdfNode = {
    ...page,
    children: page.children.filter((c) => !isPageNumber(c) && fixedSide(c) === undefined),
  };
  const contentStyle: ResolvedStyle = {
    ...pageStyle,
    width: 'auto',
    height: 'auto',
    minWidth: 'auto',
    minHeight: 'auto',
    maxWidth: 'auto',
    maxHeight: 'auto',
    margin: ZERO_EDGES,
    padding: ZERO_EDGES,
    borderWidth: NO_BORDER,
    backgroundColor: null,
    backgroundImage: null,
    opacity: 1,
  };
  const contentStyles = new Map(styles).set(content, contentStyle);
  const laid = layoutBox(content, contentStyles, frame.contentWidth, ctx);
  const contentHeight = frame.bottom - frame.top;
  const slack = fitSlack(contentHeight);
  const { units, wrappers, texts, floats, notes } = collectUnits(
    laid,
    contentHeight,
    pageGroups,
    warn,
  );

  // Per unit: the outermost wrapper top opening at it, the outermost wrapper bottom closing at
  // it, whether any of them asks for a page break before or after it or to stay with the next
  // unit, and the wrappers kept with `break-inside: avoid` that open at it, outer first.
  const opensAt = new Map<number, number>();
  const closesAt = new Map<number, number>();
  const breaksAt = new Set<number>();
  const breaksAfter = new Set<number>();
  const keepsAfter = new Set<number>();
  const keptAt = new Map<number, Wrapper[]>();
  for (const wrapper of wrappers) {
    if (!opensAt.has(wrapper.first)) opensAt.set(wrapper.first, wrapper.top);
    if (!closesAt.has(wrapper.last)) closesAt.set(wrapper.last, wrapper.bottom);
    if (wrapper.box.style.breakBefore) breaksAt.add(wrapper.first);
    if (wrapper.box.style.breakAfter) breaksAfter.add(wrapper.last);
    if (wrapper.box.style.keepWithNext) keepsAfter.add(wrapper.last);
    if (wrapper.box.style.breakInside === 'avoid') {
      keptAt.set(wrapper.first, [...(keptAt.get(wrapper.first) ?? []), wrapper]);
    }
  }
  // Elements with `min-presence-ahead`, by the unit they open at: the room they ask for below
  // them, from their bottom in the flow, and the unit they close with.
  const presenceAt = new Map<number, { last: number; bottom: number; room: number }[]>();
  const asksForRoom = (first: number, last: number, bottom: number, room: number): void => {
    if (room > 0) presenceAt.set(first, [...(presenceAt.get(first) ?? []), { last, bottom, room }]);
  };
  for (const wrapper of wrappers) {
    if (!isHeaderRow(wrapper.box.node)) {
      asksForRoom(wrapper.first, wrapper.last, wrapper.bottom, wrapper.box.style.minPresenceAhead);
    }
  }
  for (const [i, unit] of units.entries()) asksForRoom(i, i, unit.bottom, presenceOf(unit.box));
  // A header row's break goes before the first unit under the header, not where it repeats.
  for (const [i, unit] of units.entries()) {
    if (unit.header?.breakBefore && units[i - 1]?.header !== unit.header) breaksAt.add(i);
  }

  const pages: PageBuilder[] = [];
  let current!: PageBuilder;
  let cursor = 0;
  // Flow bottom of the last unit placed on this page; null right after a page break.
  let previousBottom: number | null = 0;
  let warnedAuto = false;
  // `asked`: a page break in the content starts this sheet, not the lack of room on the last one.
  const startPage = (asked = false): void => {
    if (frame.auto && !asked && pages.length > 0 && !warnedAuto) {
      warnedAuto = true;
      warn(
        `ngpdf: a pdf-page with an auto height is taller than ${String(AUTO_HEIGHT_LIMIT)}pt and breaks onto more sheets`,
      );
    }
    current = {
      placed: [...fixedViews],
      end: frame.top,
      decorations: [],
      headers: new Set(),
      units: 0,
      lastUnit: -1,
    };
    pages.push(current);
    cursor = frame.top;
  };
  startPage();

  const placements: Placement[] = [];

  /**
   * The units a split text starts a page at, when its first group would go below `startTop`.
   * Placing the groups one by one can leave a page in the middle with fewer lines than the
   * limits ask for, so each page takes as many groups as fit while the rest of the text can
   * still be laid out within them. Null when no layout keeps the limits: the groups are then
   * placed one by one. Linear in the groups, plus a binary search per group.
   */
  const planText = (run: TextRun, startTop: number, fresh: boolean): Set<number> | null => {
    const count = run.last - run.first + 1;
    const group = (i: number): Unit => at(units, run.first + i);
    const linesBefore = [0];
    for (let i = 0; i < count; i++) {
      linesBefore.push(at(linesBefore, i) + (group(i).box.text?.lines.length ?? 0));
    }
    const lines = (i: number, k: number): number => at(linesBefore, k) - at(linesBefore, i);
    const last = group(count - 1);
    const trail = Math.max(0, (closesAt.get(run.last) ?? last.bottom) - last.bottom);
    // Page y of group i at the top of a new page, after the wrappers that open with it.
    const freshTop = (i: number): number =>
      frame.top + group(i).top - (opensAt.get(run.first + i) ?? group(i).top);
    // Whether groups i..k-1 fit on a page with group i at `top`.
    const fits = (i: number, k: number, top: number): boolean =>
      top + group(k - 1).bottom - group(i).top + (k === count ? trail : 0) <= frame.bottom + slack;
    // A page ending before a break keeps `orphans` lines, one starting after a break `widows`.
    const need = (i: number): number => Math.max(run.orphans, i > 0 ? run.widows : 0);
    const endsHere = (i: number, top: number): boolean =>
      fits(i, count, top) && (i === 0 || lines(i, count) >= run.widows);
    // The largest k in [lo, hi] with test(k), for a test true up to some k and false after.
    const lastWhere = (lo: number, hi: number, test: (k: number) => boolean): number => {
      let found = lo - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (test(mid)) [found, lo] = [mid, mid + 1];
        else hi = mid - 1;
      }
      return found;
    };
    // Breaks after groups i..k-1 with k in this range keep the limits on that page and fit.
    const range = (i: number, top: number): [number, number] => [
      lastWhere(i, count - 1, (k) => lines(i, k) < need(i)) + 1,
      lastWhere(i + 1, count - 1, (k) => fits(i, k, top)),
    ];

    // ok[i]: groups i.. can be laid out within the limits, starting a page at group i.
    // okAfter[k]: how many of ok[k..count-1] hold, to test a range at once.
    const ok: boolean[] = new Array<boolean>(count).fill(false);
    const okAfter: number[] = new Array<number>(count + 1).fill(0);
    for (let i = count - 1; i > 0; i--) {
      const [lo, hi] = range(i, freshTop(i));
      ok[i] = endsHere(i, freshTop(i)) || (lo <= hi && at(okAfter, lo) - at(okAfter, hi + 1) > 0);
      okAfter[i] = at(okAfter, i + 1) + (ok[i] ? 1 : 0);
    }
    // okUpTo[k]: the largest j <= k with ok[j], or -1.
    const okUpTo: number[] = [];
    for (let k = 0; k < count; k++) okUpTo.push(ok[k] ? k : k > 0 ? at(okUpTo, k - 1) : -1);

    // Where the page starting at group i with i at `top` ends: as late as the limits allow.
    const pageEnd = (i: number, top: number): number => {
      if (endsHere(i, top)) return count;
      const [lo, hi] = range(i, top);
      const k = hi >= lo ? at(okUpTo, hi) : -1;
      return k >= lo ? k : -1;
    };

    const breaks = new Set<number>();
    let end = pageEnd(0, startTop);
    if (end < 0 && !fresh) {
      breaks.add(run.first);
      end = pageEnd(0, freshTop(0));
    }
    if (end < 0) return null;
    while (end < count) {
      breaks.add(run.first + end);
      end = pageEnd(end, freshTop(end));
    }
    return breaks;
  };
  const textAt = new Map(texts.map((run) => [run.first, run]));
  // While placing a split text: the units it starts a page at, or null to place it greedily.
  let textBreaks: Set<number> | null = null;
  let textFirst = -1;
  let textLast = -1;

  // `at` is in flow coordinates on the sheet; the offsets of relative boxes above are added after.
  const place = (
    at: Flowed,
    x: number,
    y: number,
    groups: readonly OpacityGroup[],
    on = current,
  ): void => {
    const { box } = at;
    const drawn = { box, x: x + at.dx, y: y + at.dy, ...grouped(groups) };
    on.end = Math.max(on.end, y + box.h);
    if (y + box.h > frame.bottom + slack) {
      warn(`ngpdf: ${nameOf(at)} is taller than a page and is cut at the bottom`);
      on.placed.push({ ...drawn, clipBottom: frame.bottom });
    } else {
      on.placed.push(drawn);
    }
  };

  const breaksBetween = (i: number): boolean =>
    breaksAfter.has(i) ||
    asksForBreakAfter(at(units, i).box) ||
    breaksAt.has(i + 1) ||
    asksForBreak(at(units, i + 1).box);
  // Whether unit i stays on a page with unit i + 1 (`break-after: avoid`).
  const joined = (i: number): boolean =>
    i + 1 < units.length &&
    (keepsAfter.has(i) || asksToKeepWithNext(at(units, i).box)) &&
    !breaksBetween(i);
  // A kept wrapper opening at unit i that fits a page, with the bottom it needs.
  const keptBottom = (wrapper: Wrapper): number =>
    Math.max(wrapper.bottom, closesAt.get(wrapper.last) ?? wrapper.bottom);
  const keptHere = (i: number): Wrapper | undefined =>
    keptAt.get(i)?.find((wrapper) => keptBottom(wrapper) - wrapper.top <= contentHeight + slack);

  const placeHeader = (header: Header | null, leadTop: number): void => {
    if (!header) return;
    for (const row of header.rows) {
      place(row, frame.left + row.x, leadTop + row.top - header.top, header.groups);
    }
    current.headers.add(header);
  };

  // The bottom of the wrappers that close with unit `index`, below it.
  const trailOf = (index: number, unit: Unit): number =>
    Math.max(0, (closesAt.get(index) ?? unit.bottom) - unit.bottom);

  /**
   * Places a row taller than a page in pieces, one per sheet, from `next` on the current sheet,
   * or from the top of the next one when a cell with content can't fit a piece here.
   */
  const splitRow = (
    index: number,
    unit: Unit,
    cells: readonly SplitCell[],
    planned: Plan,
    replan: () => Plan,
  ): void => {
    const row = unit.box;
    const insetTop = row.padding.top + row.border.top;
    const insetBottom = row.padding.bottom + row.border.bottom;
    // The last piece keeps the row's bottom inset and the wrappers closing with it on its sheet.
    const reserve = insetBottom + trailOf(index, unit);
    const room = (top: number, first: boolean): number =>
      frame.bottom - top - (first ? insetTop : 0);
    let next = planned;
    let starts: readonly number[] = cells.map(() => 0);
    const headerFits = headerBottom(next) <= frame.bottom + slack || current.units === 0;
    const here = headerFits
      ? nextStops(cells, starts, room(next.top, true), reserve, slack, current.units === 0)
      : null;
    if (!here) {
      startPage();
      next = replan();
    }
    let stops = here ?? nextStops(cells, starts, room(next.top, true), reserve, slack, true);
    const pieces: (RowPiece & { built: PageBuilder; page: number; plan: Plan })[] = [];
    for (;;) {
      const first = pieces.length === 0;
      const last = cells.every((cell, i) => at(stops, i) >= cell.end - EPSILON);
      let content = 0;
      for (const [i, stop] of stops.entries()) content = Math.max(content, stop - at(starts, i));
      const h = (first ? insetTop : 0) + content + (last ? insetBottom : 0);
      placeHeader(next.header, next.leadTop);
      pieces.push({
        first,
        last,
        h,
        starts,
        stops,
        built: current,
        page: pages.length - 1,
        plan: next,
      });
      current.units++;
      current.lastUnit = index;
      if (last) break;
      starts = stops;
      startPage();
      next = replan();
      stops = nextStops(cells, starts, room(next.top, false), reserve, slack, true);
    }
    // Where each piece starts in row y: a later one where the cell furthest behind resumes.
    const froms = pieces.map((piece) => {
      let start = piece.first ? 0 : Infinity;
      for (const [i, cell] of cells.entries()) {
        const from = at(piece.starts, i);
        if (from < cell.end - EPSILON) start = Math.min(start, insetTop + from);
      }
      return start;
    });
    // The pieces go in after their sheets' headers; a gradient runs over them end to end.
    const height = pieces.reduce((sum, piece) => sum + piece.h, 0);
    const sliced = pieces.length > 1 && row.style.backgroundImage !== null;
    let offset = 0;
    for (const [k, piece] of pieces.entries()) {
      const top = piece.plan.top;
      if (top + piece.h > frame.bottom + slack) {
        warn(`ngpdf: ${nameOf(unit)} is taller than a page and is cut at the bottom`);
      }
      const range = { from: at(froms, k), to: froms[k + 1] ?? Infinity };
      piece.built.end = Math.max(piece.built.end, top + piece.h);
      piece.built.placed.push({
        box: rowPieceBox(row, cells, piece, offset, height, range),
        x: frame.left + unit.x + unit.dx,
        y: top + unit.dy,
        clipBottom: frame.bottom,
        sliceTop: !piece.first,
        sliceBottom: !piece.last,
        ...(sliced && { slice: { offset, height } }),
        ...grouped(unit.groups),
      });
      offset += piece.h;
    }
    const head = at(pieces, 0);
    const tail = at(pieces, pieces.length - 1);
    cursor = tail.plan.top + tail.h;
    previousBottom = unit.bottom;
    placements.push({
      unit,
      page: head.page,
      unitShift: head.plan.top - unit.top,
      leadShift: head.plan.leadTop - head.plan.leadFlow,
      pieces: pieces.map((piece, k) => {
        const flowTop = unit.top + at(froms, k);
        return {
          page: piece.page,
          flowTop,
          shift: piece.plan.top - flowTop,
          bottom: piece.plan.top + piece.h,
        };
      }),
    });
  };

  units.forEach((unit, index) => {
    const before = units[index - 1];
    const afterPrevious = breaksAfter.has(index - 1) || (before && asksForBreakAfter(before.box));
    if ((breaksAt.has(index) || asksForBreak(unit.box) || afterPrevious) && current.units > 0) {
      startPage(true);
      previousBottom = null;
    }
    // A row taller than a page below its header splits, when its cells can break.
    const below = unit.header ? unit.header.height + unit.header.gap : 0;
    const openingSpace = unit.top - (opensAt.get(index) ?? unit.top);
    const closingSpace = trailOf(index, unit);
    let cells =
      unit.splits && unit.box.h + openingSpace + closingSpace > contentHeight - below + slack
        ? splitCells(unit.box, contentHeight)
        : null;
    // One that fits a page without its header but has a piece too tall for the room below it goes
    // whole, as a row that can't break: on a sheet of its own, without the header.
    if (
      cells &&
      unit.header &&
      unit.box.h <= contentHeight + slack &&
      !splitsBelow(unit.box, cells, contentHeight - below, trailOf(index, unit), slack)
    ) {
      cells = null;
    }
    const plan = (): Plan => {
      const header = unit.header && !current.headers.has(unit.header) ? unit.header : null;
      // A row that fits a page only without the header goes on its own page, at the top, without it.
      if (
        !cells &&
        header &&
        current.units === 0 &&
        header.height + header.gap + unit.box.h > contentHeight + slack &&
        unit.box.h <= contentHeight + slack
      ) {
        // The rest of the page continues the table without a header.
        warn(
          'ngpdf: a pdf-table header is not repeated above a row that fits a page only without it',
        );
        current.headers.add(header);
        return { header: null, leadFlow: unit.top, leadTop: cursor, top: cursor };
      }
      const leadFlow = header ? Math.min(header.top, unit.top) : unit.top;
      const anchor = previousBottom ?? opensAt.get(index) ?? leadFlow;
      const leadTop = cursor + leadFlow - anchor;
      const top = header ? leadTop + header.height + header.gap : leadTop;
      return { header, leadFlow, leadTop, top };
    };
    let next = plan();
    // The outermost kept wrapper opening here that fits a page moves whole to the next page when
    // it does not fit on this one. One taller than a page splits as if it were not kept.
    const kept = keptHere(index);
    if (
      kept &&
      current.units > 0 &&
      next.top - unit.top + keptBottom(kept) > frame.bottom + slack
    ) {
      startPage();
      previousBottom = null;
      next = plan();
    }
    // A chain of units joined by `break-after: avoid`, with the unit after it, moves to the next
    // page when it does not fit here but fits a page. Only where the chain starts, so a chain too
    // tall for a page is never cut down to the part that fits.
    // The tail of a text that began on an earlier page stays where its plan put it: moving it
    // could leave the page before with fewer lines than `orphans` and `widows` ask for.
    const carriedTail =
      index > textFirst && index <= textLast && at(placements, textFirst).page < pages.length - 1;
    // Whether the `break-after: avoid` chain starting here fits on an empty page.
    let chainFits = true;
    if (joined(index) && !(index > 0 && joined(index - 1)) && current.units > 0 && !carriedTail) {
      let end = index + 1;
      while (joined(end)) end++;
      let chainBottom = 0;
      for (let k = index; k <= end; k++) {
        const member = at(units, k);
        const wrapper = keptHere(k);
        chainBottom = Math.max(
          chainBottom,
          closesAt.get(k) ?? member.bottom,
          member.bottom,
          wrapper ? keptBottom(wrapper) : 0,
        );
      }
      const chainTop = opensAt.get(index) ?? unit.top;
      // On the next page, rows of a table get its header repeated above them, unless the chain
      // opens with the table and already spans the header.
      const repeated =
        unit.header && unit.header.top < chainTop ? unit.header.height + unit.header.gap : 0;
      chainFits = chainBottom - chainTop + repeated <= contentHeight + slack;
      if (chainFits && next.top - unit.top + chainBottom > frame.bottom + slack) {
        startPage();
        previousBottom = null;
        next = plan();
      }
    }
    // An element that lands whole on this sheet with less room below it than its
    // `min-presence-ahead` moves to the next one, with the `break-after: avoid` chain that ends at
    // it. Checked where the chain starts, or at the unit when there is no chain. The last unit,
    // and one a forced page break follows, have nothing after them on this sheet to make room for.
    // A chain too tall for a page is left alone, as above: moving it would only add a sheet.
    if (chainFits && !(index > 0 && joined(index - 1)) && current.units > 0 && !carriedTail) {
      let end = index;
      while (joined(end)) end++;
      const shift = next.top - unit.top;
      let tooClose = false;
      for (let k = index; k <= end && !tooClose; k++) {
        tooClose = (presenceAt.get(k) ?? []).some(
          (element) =>
            element.last < units.length - 1 &&
            !breaksBetween(element.last) &&
            shift + element.bottom <= frame.bottom + slack &&
            shift + element.bottom + element.room > frame.bottom + slack,
        );
      }
      if (tooClose) {
        startPage();
        previousBottom = null;
        next = plan();
      }
    }
    const run = textAt.get(index);
    if (run) {
      textBreaks = unit.header ? null : planText(run, next.top, current.units === 0);
      textFirst = run.first;
      textLast = run.last;
    }
    if (cells) {
      splitRow(index, unit, cells, next, () => {
        previousBottom = null;
        return plan();
      });
      return;
    }
    const planned = index <= textLast ? textBreaks : null;
    const trail = trailOf(index, unit);
    const overflows =
      Math.max(next.top + unit.box.h + trail, headerBottom(next)) > frame.bottom + slack;
    if ((planned ? planned.has(index) : overflows) && current.units > 0) {
      startPage();
      previousBottom = null;
      next = plan();
    }
    const { header, leadFlow, leadTop, top } = next;
    placeHeader(header, leadTop);
    place(unit, frame.left + unit.x, top, unit.groups);
    current.units++;
    current.lastUnit = index;
    cursor = top + unit.box.h;
    previousBottom = unit.bottom;
    placements.push({
      unit,
      page: pages.length - 1,
      unitShift: top - unit.top,
      leadShift: leadTop - leadFlow,
    });
  });

  // An absolute box goes on the sheet where its top lands, moved like the unit at or above that
  // flow y. One whose top falls below that sheet goes to the top of the next unit's sheet.
  // Placements are in flow order, so each box is a binary search.
  const spots: { page: number; y: number }[] = [];
  // Boxes below the last unit's sheet, which get sheets of their own after the loop.
  const beyond: { float: Float; spot: { page: number; y: number } }[] = [];
  for (const float of floats) {
    let lo = 0;
    let hi = placements.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (at(placements, mid).unit.top <= float.top + EPSILON) [found, lo] = [mid, mid + 1];
      else hi = mid - 1;
    }
    const above = placements[Math.max(0, found)];
    // In a split row, the piece the box's top lands in.
    const pieces = above?.pieces ?? [];
    let piece = pieces[0];
    for (const candidate of pieces) if (candidate.flowTop <= float.top + EPSILON) piece = candidate;
    let page = piece?.page ?? above?.page ?? 0;
    let y = float.top + (piece?.shift ?? above?.unitShift ?? frame.top);
    if (y >= frame.bottom - EPSILON) {
      const below = placements[found + 1];
      if (below) {
        page = below.page;
        y = float.top + below.unitShift;
      } else {
        const spot = { page, y };
        spots.push(spot);
        beyond.push({ float, spot });
        continue;
      }
    }
    spots.push({ page, y });
  }
  // They go on as the flow would: by their tops, the first one at the top of a new sheet and the
  // rest moved with it, starting another sheet when the top falls below this one.
  let beyondShift = 0;
  let beyondPage = -1;
  for (const { float, spot } of [...beyond].sort((a, b) => a.float.top - b.float.top)) {
    // Yoga's tops are float32, off by up to half a step each, so two tops a content height apart
    // can come out short of it by a few of the larger top's steps (2^-23 of it).
    const slack = Math.max(EPSILON, float.top * 2 ** -21);
    if (beyondPage < 0 || float.top + beyondShift >= frame.bottom - slack) {
      startPage();
      beyondPage = pages.length - 1;
      beyondShift = frame.top - float.top;
    }
    spot.page = beyondPage;
    spot.y = float.top + beyondShift;
  }
  floats.forEach((float, i) => {
    const { page, y } = at(spots, i);
    // Never above the content top, as a unit moved to a new sheet.
    place(float, frame.left + float.x, Math.max(frame.top, y), float.groups, at(pages, page));
  });

  // A note goes on the sheet of the unit it is attached to, moved as that unit was. Rows in a
  // table have no margins, so a table's first row moves as its repeated header does. For a split
  // row, that is the piece where the note's point falls: the last one for a note after the row.
  for (const note of notes) {
    const placement = placements[note.unit];
    let piece = placement?.pieces?.[0];
    for (const candidate of placement?.pieces ?? []) {
      if (candidate.flowTop <= note.top + EPSILON) piece = candidate;
    }
    const shift = piece?.shift ?? placement?.unitShift ?? frame.top;
    at(pages, piece?.page ?? placement?.page ?? 0).placed.push({
      box: note.box,
      x: frame.left + note.x + note.dx,
      y: note.top + shift + note.dy,
    });
  }

  if (draws(pageStyle)) {
    const box: Box = {
      node: page,
      style: { ...pageStyle, opacity: 1 },
      x: 0,
      y: 0,
      w: frame.width,
      h: frame.height,
      padding: NO_BORDER,
      border: pageStyle.borderWidth,
      children: [],
    };
    for (const built of pages) built.decorations.push({ box, x: 0, y: 0, ...grouped(pageGroups) });
  }
  for (const wrapper of wrappers) {
    // A link's area and an anchor's place are drawn with its pieces, so such a wrapper always has
    // them.
    const marked = wrapper.box.link !== undefined || wrapper.box.anchor !== undefined;
    // Debug outlines draw every wrapper, so its pieces are kept; they change no position.
    if (!draws(wrapper.box.style) && !marked && !ctx.debug) continue;
    const first = at(placements, wrapper.first);
    const last = at(placements, wrapper.last);
    const lastPage = last.pieces?.at(-1)?.page ?? last.page;
    // `full` is the piece's height before the page bottom cuts it.
    const pieces: { page: number; top: number; h: number; full: number }[] = [];
    for (let p = first.page; p <= lastPage; p++) {
      const built = at(pages, p);
      const top = p === first.page ? Math.max(frame.top, wrapper.top + first.leadShift) : frame.top;
      const lastHere = p === lastPage ? last : at(placements, built.lastUnit);
      // On a cut, the piece still covers the wrappers nested in it that close on this page.
      const flowEnd =
        p === lastPage ? wrapper.bottom : (closesAt.get(built.lastUnit) ?? lastHere.unit.bottom);
      // A row split across sheets ends with its piece there, and its last piece ends the row.
      const rowPieces = lastHere.pieces ?? [];
      const lastPiece = rowPieces.at(-1);
      const piece = rowPieces.find((candidate) => candidate.page === p);
      let end = flowEnd + lastHere.unitShift;
      if (piece && piece !== lastPiece) end = piece.bottom;
      else if (lastPiece) end = flowEnd - lastHere.unit.bottom + lastPiece.bottom;
      const full = Math.max(0, end - top);
      pieces.push({ page: p, top, h: Math.min(full, Math.max(0, frame.bottom - top)), full });
    }
    // A gradient runs once over the pieces put end to end, uncut, so each sheet shows its part.
    const cut = pieces.length > 1 || pieces.some((piece) => piece.full > piece.h + slack);
    const sliced = cut && wrapper.box.style.backgroundImage !== null;
    const height = pieces.reduce((sum, piece) => sum + piece.full, 0);
    let offset = 0;
    for (const piece of pieces) {
      at(pages, piece.page).decorations.push({
        box: { ...opaque(wrapper.box), h: piece.h, children: [] },
        x: frame.left + wrapper.x + wrapper.dx,
        y: piece.top + wrapper.dy,
        sliceTop: piece.page !== first.page,
        sliceBottom: piece.page !== lastPage,
        ...(sliced && { slice: { offset, height } }),
        ...grouped(within(wrapper.groups, wrapper.box.node, wrapper.box.style.opacity)),
      });
      offset += piece.full;
    }
  }

  const sheet = (built: PageBuilder, shift: number): PageLayout => ({
    width: frame.width,
    height: frame.height + shift,
    content: {
      x: base.left,
      y: base.top,
      w: base.contentWidth,
      h: Math.max(0, base.innerBottom + shift - base.top),
    },
    placed: built.placed,
    decorations: built.decorations,
    ...(pageNumber
      ? { pageNumber: shift === 0 ? pageNumber : { ...pageNumber, y: pageNumber.y + shift } }
      : {}),
  });
  if (!frame.auto) return pages.map((built) => sheet(built, 0));

  // An auto height: each sheet ends below its lowest box, and what sits under the flow (bottom
  // fixed views, the page number, the padding) moves up with it.
  const lastPlacement = placements.at(-1);
  const below = new Set(bottoms);
  // Where a unit ends: its sheet, and page y minus flow y at its bottom. A split row ends with
  // its last piece.
  const endOf = (placement: Placement): { page: number; shift: number } => {
    const piece = placement.pieces?.at(-1);
    return piece
      ? { page: piece.page, shift: piece.bottom - placement.unit.bottom }
      : { page: placement.page, shift: placement.unitShift };
  };
  return pages.map((built, index) => {
    let end = built.end;
    for (const piece of built.decorations) {
      if (piece.box.node !== page) end = Math.max(end, piece.y + piece.box.h);
    }
    // The wrappers closing with the sheet's last unit end there, drawn or not.
    const lastHere = placements[built.lastUnit];
    const lastEnd = lastHere && endOf(lastHere);
    if (lastHere && lastEnd?.page === index) {
      const closes = closesAt.get(built.lastUnit) ?? lastHere.unit.bottom;
      end = Math.max(end, closes + lastEnd.shift);
    }
    // The last unit's bottom margin, which no box covers, counts on the sheet it ends.
    const flowEnd = lastPlacement && endOf(lastPlacement);
    if (flowEnd?.page === index) end = Math.max(end, laid.h + flowEnd.shift);
    // A sheet is never 0 tall, which PDF does not allow.
    const height = Math.max(1, Math.min(end, frame.bottom) + frame.height - frame.bottom);
    const shift = height - frame.height;
    const decorations = built.decorations.map((piece) =>
      piece.box.node === page ? { ...piece, box: { ...piece.box, h: height } } : piece,
    );
    const placed = built.placed.map((item) =>
      below.has(item) ? { ...item, y: item.y + shift } : item,
    );
    return sheet({ ...built, placed, decorations }, shift);
  });
}
