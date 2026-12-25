import LineBreaker from 'linebreak';
import type { Color } from './color';
import { mayHoldEmoji } from './emoji';
import { covers, fontFor, normalizeText, shapeText, SOFT_HYPHEN, type ShapedText } from './fonts';
import { graphemeCount, graphemeStarts } from './graphemes';
import { MAX_TEXT_LENGTH } from './limits';
import type { ImageAsset } from './images';
import type { TextStyle } from './style';
import type { FontMetrics, FontName } from './writer';

/** A piece of a line drawn in one font, size, color and decoration. */
export interface TextRun {
  readonly text: string;
  readonly font: FontName;
  readonly size: number;
  readonly color: Color;
  readonly decoration: TextStyle['textDecoration'];
  /** Points after each character, included in `width`. */
  readonly letterSpacing: number;
  /** Offset from the start of the line. */
  readonly x: number;
  readonly width: number;
  /** Height of the font above its baseline. */
  readonly ascent: number;
  /** Points the run's baseline is above the line's (negative is below); absent for 0. */
  readonly shift?: number;
  /** Depth of the font below its baseline. With its ascent, the content its half-leading splits. */
  readonly descent: number;
  /** The URL of the pdf-link the run belongs to, or `#name` for one to an anchor. */
  readonly link?: string;
  /**
   * Set on a run of emoji: each of its grapheme clusters is this image, 1 em square, and `font`
   * is the text font its decoration is drawn in.
   */
  readonly emoji?: ImageAsset;
}

export interface TextLine {
  readonly text: string;
  readonly width: number;
  /** Top of the line box. */
  readonly y: number;
  /** The tallest run's font size times the paragraph's line height. */
  readonly height: number;
  /**
   * The baseline, below `y`. Each run's line height is split evenly above and below its content
   * (CSS half-leading), and the run that reaches highest above its baseline sets it.
   */
  readonly ascent: number;
  /**
   * The paragraph's last line, or a line that ends at a kept line break: `text-align: justify`
   * leaves it at the start.
   */
  readonly last: boolean;
  readonly runs: readonly TextRun[];
}

/** The fonts of a text, from `fontChain`. Without it, text is drawn in one standard font. */
export interface TextFonts {
  readonly chain: readonly FontName[];
  /** Receives the characters no font in the chain has. */
  readonly missing?: (chars: string[]) => void;
}

/** A piece of a paragraph in one text style, such as the text of a pdf-span. */
export interface TextRange {
  readonly text: string;
  readonly style: TextStyle;
  readonly fonts?: TextFonts;
  /** The checked URL of the pdf-link the range is in, or `#name` for one to an anchor. */
  readonly link?: string;
  /** Images of emoji by sequence; an emoji with one is drawn as it, 1 em square. */
  readonly emoji?: ReadonlyMap<string, ImageAsset>;
}

/** What applies to a paragraph as a whole: its line height and optional line and height limits. */
export type ParagraphStyle = TextStyle & {
  /** The most lines kept; the last ends in an ellipsis when text was cut. */
  readonly maxLines?: number | null;
  /**
   * The height the kept lines must fit in, cut as with `maxLines`. The first line is kept even
   * when it does not fit.
   */
  readonly heightLimit?: number | null;
};

export interface TextBlock {
  readonly lines: readonly TextLine[];
  readonly width: number;
  readonly height: number;
}

/** The word gaps in `text` that justified text widens: runs of spaces and no-break spaces, as in CSS. */
export function wordGaps(text: string): number {
  return text.match(/[ \u00a0]+/g)?.length ?? 0;
}

// yoga-layout's MeasureMode.Undefined: no width constraint.
const MEASURE_MODE_UNDEFINED = 0;
// How far over `maxWidth` the summed character widths may be and still be tried by measuring.
const KERNING_SLACK = 1.25;
const ELLIPSIS = '…';
// Line tops add up in floating point, and Yoga rounds a box height: a line this close fits.
const HEIGHT_SLACK = 0.01;
// For a font without U+2026.
const ELLIPSIS_DOTS = '...';
// U+2010 HYPHEN, or the hyphen-minus in a font without it (every standard font: it is not WinAnsi).
const HYPHEN = '\u2010';
const HYPHEN_MINUS = '-';
// As browsers do by default: words of 5 letters or more, at least 2 letters on each side.
const HYPHENATE_MIN_WORD = 5;
const HYPHENATE_MIN_SIDE = 2;
// CSS `tab-size`: tab stops every 8 spaces.
const TAB_SIZE = 8;

/**
 * The app's hyphenation function: the word cut into pieces that join back to it, such as
 * `['hy', 'phen', 'ation']`. `language` is the document's `language`.
 */
export type Hyphenate = (word: string, language: string | undefined) => readonly string[];

/** What `hyphens: auto` needs from the render. */
export interface TextHyphenation {
  readonly hyphenate?: Hyphenate;
  /** The document's language, passed to `hyphenate`. */
  readonly language?: string;
  /** Dev-mode warnings: a missing or failing hyphenation function. */
  readonly warn?: (message: string) => void;
}

function assertTextSize(ranges: readonly TextRange[]): void {
  let length = 0;
  for (const range of ranges) length += range.text.length;
  if (length > MAX_TEXT_LENGTH) throw new Error('ngpdf: text longer than 1 MB');
}

interface CachedBlock {
  readonly block: TextBlock;
  /** Characters replaced by `?`, reported again each time the block is used. */
  readonly replaced: readonly string[];
  /** Characters no font has, reported the same way. */
  readonly missing: readonly string[];
}

/**
 * Text measuring reused within one render. `renderDocument` creates one and passes it down in
 * `LayoutContext`, as it does `metrics` and `images`, so renders share nothing. Its contents are
 * private: callers can only create one and hand it to `layoutText` and `measureText`.
 */
export class TextMeasureCache {
  /** Laid-out blocks, by text, then by font, size, line height and width. */
  readonly #blocks = new Map<string, Map<string, CachedBlock>>();
  /** Drawn widths, by font and size, then by string. */
  readonly #widths = new Map<string, Map<string, number>>();
  readonly #hyphenation: TextHyphenation;
  /** Where each word asked about may break, as offsets in it; empty when it may not. */
  readonly #hyphenPoints = new Map<string, readonly number[]>();
  #warnedBadWord = false;

  /** `hyphenation` holds the render's hyphenation function, called through `hyphenPoints`. */
  constructor(hyphenation: TextHyphenation = {}) {
    this.#hyphenation = hyphenation;
  }

  /** Whether `hyphens: auto` can ask a function; warns (once per message) when it cannot. */
  canHyphenate(): boolean {
    if (this.#hyphenation.hyphenate) return true;
    this.#hyphenation.warn?.(
      'ngpdf: hyphens: auto needs providePdfHyphenation; words break only at soft hyphens',
    );
    return false;
  }

  /**
   * The offsets in `word` where the hyphenation function allows a break, asked once per word. A
   * throw, or pieces that do not join back to the word, give none, with one warning per render.
   */
  hyphenPoints(word: string): readonly number[] {
    let points = this.#hyphenPoints.get(word);
    if (!points) {
      points = this.#askHyphenate(word);
      this.#hyphenPoints.set(word, points);
    }
    return points;
  }

  #askHyphenate(word: string): readonly number[] {
    const { hyphenate, language } = this.#hyphenation;
    if (!hyphenate) return [];
    let pieces: unknown;
    try {
      pieces = hyphenate(word, language);
    } catch {
      pieces = undefined;
    }
    const points: number[] = [];
    let joined = '';
    if (Array.isArray(pieces)) {
      for (const piece of pieces as unknown[]) {
        if (typeof piece !== 'string') {
          joined = '';
          break;
        }
        joined += piece;
        points.push(joined.length);
      }
    }
    if (joined !== word) {
      if (!this.#warnedBadWord) {
        this.#warnedBadWord = true;
        this.#hyphenation.warn?.(
          `ngpdf: the hyphenation function failed or returned pieces that are not the word, for "${word}"; words it fails on are not hyphenated`,
        );
      }
      return [];
    }
    // The end of the word is not a break inside it.
    points.pop();
    return points.filter((point) => point > 0);
  }

  /** The block for `text` under `key`, made with `make` the first time. */
  block(text: string, key: string, make: () => CachedBlock): CachedBlock {
    let byKey = this.#blocks.get(text);
    if (!byKey) {
      byKey = new Map();
      this.#blocks.set(text, byKey);
    }
    let cached = byKey.get(key);
    if (!cached) {
      cached = make();
      byKey.set(key, cached);
    }
    return cached;
  }

  /**
   * `metrics.widthOf` for one font and size, remembering every string it measures. Without
   * `ligatures`, as letter-spaced text is measured, the optional ligatures are left out.
   */
  widthOf(
    metrics: FontMetrics,
    font: FontName,
    size: number,
    ligatures = true,
  ): (chunk: string) => number {
    const fontKey = `${font} ${String(size)}${ligatures ? '' : ' no-ligatures'}`;
    let widths = this.#widths.get(fontKey);
    if (!widths) {
      widths = new Map();
      this.#widths.set(fontKey, widths);
    }
    const known = widths;
    return (chunk) => {
      let width = known.get(chunk);
      if (width === undefined) {
        width = ligatures
          ? metrics.widthOf(chunk, font, size)
          : metrics.widthOf(chunk, font, size, false);
        known.set(chunk, width);
      }
      return width;
    };
  }
}

type WhiteSpace = TextStyle['whiteSpace'];

/** One piece under its `white-space`: CRLF and CR read as LF, then what the value collapses. */
function collapsePiece(piece: string, whiteSpace: WhiteSpace): string {
  switch (whiteSpace) {
    case 'normal':
    case 'nowrap':
      return piece.replace(/[ \t\r\n]+/g, ' ');
    case 'pre-line':
      return piece
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .replace(/ ?\n ?/g, '\n');
    case 'pre':
    case 'pre-wrap':
      return piece.replace(/\r\n?/g, '\n');
  }
}

/** Whether spaces of text under `whiteSpace` collapse (and are trimmed at the ends). */
const spacesCollapse = (whiteSpace: WhiteSpace): boolean =>
  whiteSpace !== 'pre' && whiteSpace !== 'pre-wrap';

/** Whether `trim()` would drop the unit at `at`; a kept line break stops the trim. */
const trimsAt = (piece: string, at: number): boolean => {
  const unit = piece.charAt(at);
  return unit !== '\n' && unit.trim() === '';
};

/**
 * CSS `white-space` over a paragraph split into pieces, each under its own value (`normal` when
 * `modes` is left out). Under `normal` and `nowrap`, runs of space, tab and line breaks become one
 * space; under `pre-line`, line breaks stay and the spaces around them go. A collapsing space
 * after a space or a line break is dropped across pieces too (it stays in the piece where the run
 * starts), and collapsing spaces at the ends of the whole paragraph are trimmed. Returns one
 * string per piece.
 */
export function collapseWhitespace(
  pieces: readonly string[],
  modes?: readonly WhiteSpace[],
): string[] {
  const modeOf = (i: number): WhiteSpace => modes?.[i] ?? 'normal';
  let spaceBefore = false;
  const collapsed = pieces.map((piece, i) => {
    let out = collapsePiece(piece, modeOf(i));
    const collapses = spacesCollapse(modeOf(i));
    if (collapses && spaceBefore && out.startsWith(' ')) out = out.slice(1);
    if (out !== '') spaceBefore = out.endsWith('\n') || (collapses && out.endsWith(' '));
    return out;
  });
  // Trimmed piece by piece from each end, while the space there collapses.
  const starts = collapsed.map(() => 0);
  const ends = collapsed.map((piece) => piece.length);
  for (let i = 0; i < collapsed.length; i++) {
    const piece = collapsed[i] ?? '';
    if (!spacesCollapse(modeOf(i))) {
      if (piece !== '') break;
      continue;
    }
    let trimmed = 0;
    while (trimmed < piece.length && trimsAt(piece, trimmed)) trimmed++;
    starts[i] = trimmed;
    if (trimmed < piece.length) break;
  }
  for (let i = collapsed.length - 1; i >= 0; i--) {
    const piece = collapsed[i] ?? '';
    if (!spacesCollapse(modeOf(i))) {
      if (piece !== '') break;
      continue;
    }
    let kept = piece.length;
    while (kept > 0 && trimsAt(piece, kept - 1)) kept--;
    ends[i] = kept;
    if (kept > 0) break;
  }
  return collapsed.map((piece, i) => {
    const from = starts[i] ?? 0;
    return piece.slice(from, Math.max(from, ends[i] ?? piece.length));
  });
}

/**
 * CSS `text-transform` over the collapsed pieces of a paragraph, each in its own range's transform.
 * A word starts at the paragraph start or after whitespace, across pieces. `capitalize` uppercases
 * a word's first letter, skipping punctuation before it; a word that starts with a digit stays.
 */
function transformText(
  pieces: readonly string[],
  transforms: readonly TextStyle['textTransform'][],
): string[] {
  if (transforms.every((transform) => transform === 'none')) return [...pieces];
  let wordStart = true;
  return pieces.map((piece, i) => {
    const transform = transforms[i] ?? 'none';
    let out = '';
    for (const char of piece) {
      let drawn = char;
      if (/\s/u.test(char)) wordStart = true;
      else if (/[\p{L}\p{N}]/u.test(char)) {
        if (transform === 'capitalize' && wordStart) drawn = char.toUpperCase();
        wordStart = false;
      }
      if (transform === 'uppercase') drawn = char.toUpperCase();
      else if (transform === 'lowercase') drawn = char.toLowerCase();
      out += drawn;
    }
    return out;
  });
}

/** Positions in `text` after which a line may break (UAX #14); the last one is `text.length`. */
function breakPositions(text: string): number[] {
  const positions: number[] = [];
  const breaker = new LineBreaker(text);
  for (let next = breaker.nextBreak(); next; next = breaker.nextBreak()) {
    positions.push(next.position);
  }
  return positions;
}

/** The largest `index` in `[low, high]` where `holds(index)`, or `low - 1`; `holds` is monotone. */
function lastWhere(low: number, high: number, holds: (index: number) => boolean): number {
  let lo = low - 1;
  let hi = high;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (holds(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Breaks `text` into lines no wider than `maxWidth`, at Unicode line break opportunities. A word
 * wider than `maxWidth` is split at the last character that fits (at least one per line).
 *
 * Every line's drawn width, `widthOf(line.text)`, is at most `maxWidth`, unless a single character
 * is wider than `maxWidth`. Kerning makes the drawn width differ from the sum of the character
 * widths, so the sums (prefix sums, built once) only give a starting guess for each line's end, taken up
 * to 25% over `maxWidth` to allow for kerning that narrows the text;
 * the guess is then measured for real and, if it overflows, the end is found by binary search over
 * the candidate ends, measuring each candidate. A line is never given up without being measured.
 *
 * Cost: O(n) for the prefix sums and the break positions, then per line O(log n) steps for the
 * guess plus O(log k) measures of at most k characters (k is about one line), so O(n log k) in the
 * worst case. Every line takes at least one character, so no text is lost.
 */
export function layoutText(
  text: string,
  style: TextStyle,
  maxWidth: number,
  metrics: FontMetrics,
  warn: (chars: string[]) => void = () => undefined,
  cache: TextMeasureCache = new TextMeasureCache(),
  fonts?: TextFonts,
): TextBlock {
  return layoutRanges(
    [{ text, style, ...(fonts && { fonts }) }],
    style,
    maxWidth,
    metrics,
    warn,
    cache,
  );
}

/** A font at one size, color and decoration, and the run's link: what a run is drawn in. */
interface Face {
  readonly font: FontName;
  readonly size: number;
  readonly color: Color;
  readonly decoration: TextStyle['textDecoration'];
  readonly letterSpacing: number;
  readonly ascent: number;
  readonly shift?: number;
  readonly descent: number;
  readonly link?: string;
  readonly emoji?: ImageAsset;
}

/** What a range contributes to the cache key: its length and everything its faces depend on. */
function rangeKey(range: TextRange): string {
  const {
    fontSize,
    color,
    textDecoration,
    letterSpacing,
    textTransform,
    hyphens,
    baselineShift,
    whiteSpace,
  } = range.style;
  const chain = range.fonts?.chain ?? [fontFor(range.style)];
  return `${String(range.text.length)}:${chain.join(',')}:${String(fontSize)}^${String(baselineShift)}:${String(color.r)},${String(color.g)},${String(color.b)},${String(color.a)}:${textDecoration}:${String(letterSpacing)}:${textTransform}:${hyphens}:${whiteSpace}:${range.link ?? ''}:${range.emoji?.size ? 'emoji' : ''}`;
}

/** The text, faces and per-unit face index of a paragraph, each range shaped in its own chain. */
interface ShapedRanges {
  readonly text: string;
  readonly faces: readonly Face[];
  readonly faceAt: Uint16Array;
  readonly clusterStarts?: readonly number[];
  readonly replaced: readonly string[];
  readonly missing: readonly string[];
  /** Where a word may break at a soft hyphen: offsets in `text`, in order, inside the text. */
  readonly softBreaks: readonly number[];
  /** 1 for each unit of `text` in a range with `hyphens: auto`; undefined when there is none. */
  readonly autoAt?: Uint8Array;
  /** For an emoji face, the face of the text around it, which an ellipsis after it takes. */
  readonly textFace?: ReadonlyMap<number, number>;
  /**
   * `NO_WRAP` and `KEEP_SPACES` for each unit of `text`, from its range's `white-space`;
   * undefined when every range is `normal`.
   */
  readonly whiteSpaceAt?: Uint8Array;
  /** Where each range's text starts, with the faces of its font list in list order, by `start`. */
  readonly chains: readonly ChainSpan[];
}

/** The faces of a range's `font-family` list, from offset `start` of the shaped text on. */
interface ChainSpan {
  readonly start: number;
  readonly faces: readonly number[];
}

/** The index in `chains` of the span holding offset `at`. */
function chainAt(chains: readonly ChainSpan[], at: number): number {
  let low = 0;
  let high = chains.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((chains[mid]?.start ?? 0) <= at) low = mid;
    else high = mid - 1;
  }
  return low;
}

/**
 * Drops each soft hyphen next to whitespace (across pieces too) or at the paragraph's ends, so
 * none sits between spaces that collapse, or at an end where it could never break.
 */
function dropLooseSoftHyphens(pieces: readonly string[]): string[] {
  const whole = pieces.join('');
  if (!whole.includes(SOFT_HYPHEN)) return [...pieces];
  const loose = (char: string | undefined): boolean =>
    char === undefined || char === ' ' || char === '\t' || char === '\r' || char === '\n';
  // A soft hyphen and a space are one UTF-16 unit each, so units are enough here.
  const keep = new Uint8Array(whole.length).fill(1);
  // The nearest unit before each soft hyphen that is not one, then the nearest after it.
  const before: (string | undefined)[] = [];
  let last: string | undefined;
  for (let i = 0; i < whole.length; i++) {
    const unit = whole.charAt(i);
    before.push(last);
    if (unit !== SOFT_HYPHEN) last = unit;
  }
  let next: string | undefined;
  for (let i = whole.length - 1; i >= 0; i--) {
    const unit = whole.charAt(i);
    if (unit !== SOFT_HYPHEN) next = unit;
    else if (loose(before[i]) || loose(next)) keep[i] = 0;
  }
  let offset = 0;
  return pieces.map((piece) => {
    let out = '';
    for (let i = 0; i < piece.length; i++) if (keep[offset + i]) out += piece.charAt(i);
    offset += piece.length;
    return out;
  });
}

// Flags of `ShapedRanges.whiteSpaceAt`: the text does not wrap, and its spaces do not collapse.
const NO_WRAP = 1;
const KEEP_SPACES = 2;

function whiteSpaceFlags(whiteSpace: WhiteSpace): number {
  return (
    (whiteSpace === 'nowrap' || whiteSpace === 'pre' ? NO_WRAP : 0) |
    (spacesCollapse(whiteSpace) ? 0 : KEEP_SPACES)
  );
}

const TAB = 9;
const LINE_FEED = 10;
const SPACE = 32;

/**
 * `text` cut around its tabs and line feeds, which are layout, not glyphs: each is a part of its
 * own, kept out of shaping.
 */
function splitControls(text: string): string[] {
  if (!text.includes('\t') && !text.includes('\n')) return [text];
  const parts: string[] = [];
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit !== TAB && unit !== LINE_FEED) continue;
    if (i > from) parts.push(text.slice(from, i));
    parts.push(text.charAt(i));
    from = i + 1;
  }
  if (from < text.length) parts.push(text.slice(from));
  return parts;
}

/** `text` cut into its text and the emoji that have an image, in order. */
function splitEmoji(
  text: string,
  emoji: ReadonlyMap<string, ImageAsset> | undefined,
): (string | { readonly emoji: string; readonly image: ImageAsset })[] {
  if (!emoji?.size || !mayHoldEmoji(text)) return [text];
  const parts: (string | { emoji: string; image: ImageAsset })[] = [];
  let pending = '';
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  for (const { segment } of segmenter.segment(text)) {
    const image = emoji.get(segment);
    if (!image) {
      pending += segment;
      continue;
    }
    if (pending !== '') parts.push(pending);
    pending = '';
    parts.push({ emoji: segment, image });
  }
  if (pending !== '' || parts.length === 0) parts.push(pending);
  return parts;
}

function shapeRanges(ranges: readonly TextRange[], metrics: FontMetrics): ShapedRanges {
  const faces: Face[] = [];
  const faceIndex = new Map<string, number>();
  const faceOf = (font: FontName, style: TextStyle, link: string | undefined): number => {
    const { fontSize: size, color, textDecoration: decoration, letterSpacing } = style;
    const shift = style.baselineShift;
    const key = `${font}:${String(size)}^${String(shift)}:${String(color.r)},${String(color.g)},${String(color.b)},${String(color.a)}:${decoration}:${String(letterSpacing)}:${link ?? ''}`;
    let index = faceIndex.get(key);
    if (index === undefined) {
      index = faces.length;
      const ascent = metrics.ascent(font, size);
      // Without a descent, the content is taken as 1 em tall.
      const descent = metrics.descent?.(font, size) ?? size - ascent;
      faces.push({
        font,
        size,
        color,
        decoration,
        letterSpacing,
        ascent,
        ...(shift !== 0 && { shift }),
        descent,
        ...(link !== undefined && { link }),
      });
      faceIndex.set(key, index);
    }
    return index;
  };

  // Soft hyphens are kept through collapsing and transforming, and shaping takes them out.
  const pieces = transformText(
    collapseWhitespace(
      dropLooseSoftHyphens(ranges.map((range) => normalizeText(range.text, true))),
      ranges.map((range) => range.style.whiteSpace),
    ),
    ranges.map((range) => range.style.textTransform),
  );
  const textFace = new Map<number, number>();
  const emojiFaceOf = (emoji: string, image: ImageAsset, range: TextRange, text: number) => {
    const { fontSize: size, color, textDecoration: decoration, letterSpacing } = range.style;
    const key = `emoji ${emoji}:${String(text)}`;
    let index = faceIndex.get(key);
    if (index === undefined) {
      index = faces.length;
      const font = faces[text]?.font ?? fontFor(range.style);
      // 1 em tall with its bottom on the font's descent.
      const descent = metrics.descent?.(font, size) ?? 0;
      const ascent = size - descent;
      faces.push({
        font,
        size,
        color,
        decoration,
        letterSpacing,
        ascent,
        ...(range.style.baselineShift !== 0 && { shift: range.style.baselineShift }),
        descent,
        ...(range.link !== undefined && { link: range.link }),
        emoji: image,
      });
      faceIndex.set(key, index);
      textFace.set(index, text);
    }
    return index;
  };
  const shapedPieces = ranges.flatMap((range, i) => {
    const chain = range.fonts?.chain ?? [fontFor(range.style)];
    // Registered in chain order, so for a single range a face index is its chain index.
    const toFace = chain.map((font) => faceOf(font, range.style, range.link));
    const parts = splitControls(pieces[i] ?? '').flatMap(
      (part): (ReturnType<typeof splitEmoji>[number] | { readonly control: string })[] =>
        part === '\t' || part === '\n' ? [{ control: part }] : splitEmoji(part, range.emoji),
    );
    return parts.map((part) => {
      if (typeof part === 'string') {
        return { range, shaped: shapeText(part, chain, metrics), toFace, chain: toFace };
      }
      if ('control' in part) {
        // Drawn as nothing: a line break ends the line, a tab moves to the next stop of this face.
        const shaped: ShapedText = {
          text: part.control,
          fontAt: new Uint16Array(1),
          clusterStarts: [0, 1],
          replaced: [],
          missing: [],
          softHyphens: [],
        };
        return { range, shaped, toFace: [toFace[0] ?? 0], chain: toFace };
      }
      const shaped: ShapedText = {
        text: part.emoji,
        fontAt: new Uint16Array(part.emoji.length),
        clusterStarts: [0, part.emoji.length],
        replaced: [],
        missing: [],
        softHyphens: [],
      };
      return {
        range,
        shaped,
        toFace: [emojiFaceOf(part.emoji, part.image, range, toFace[0] ?? 0)],
        chain: toFace,
      };
    });
  });

  const nonEmpty = shapedPieces.filter(({ shaped }) => shaped.text !== '');
  const [only] = nonEmpty;
  if (nonEmpty.length === 1 && only?.toFace.every((face, i) => face === i)) {
    const { hyphens, whiteSpace } = only.range.style;
    const flags = whiteSpaceFlags(whiteSpace);
    return {
      ...only.shaped,
      faces,
      faceAt: only.shaped.fontAt,
      chains: [{ start: 0, faces: only.chain }],
      softBreaks:
        hyphens === 'none' ? [] : softBreaksIn(only.shaped.softHyphens, 0, only.shaped.text.length),
      ...(hyphens === 'auto' && { autoAt: new Uint8Array(only.shaped.text.length).fill(1) }),
      ...(flags !== 0 && {
        whiteSpaceAt: new Uint8Array(only.shaped.text.length).fill(flags),
      }),
    };
  }

  let text = '';
  const faceAt: number[] = [];
  const replaced = new Set<string>();
  const missing = new Set<string>();
  const anyClusters = nonEmpty.some(({ shaped }) => shaped.clusterStarts);
  const clusterStarts: number[] = [];
  const softHyphens: number[] = [];
  const anyAuto = nonEmpty.some(({ range }) => range.style.hyphens === 'auto');
  const autoSpans: [number, number][] = [];
  const anyWhiteSpace = nonEmpty.some(({ range }) => whiteSpaceFlags(range.style.whiteSpace));
  const whiteSpaceSpans: [number, number, number][] = [];
  const chains: ChainSpan[] = [];
  for (const { range, shaped, toFace, chain } of nonEmpty) {
    const offset = text.length;
    if (anyWhiteSpace) {
      whiteSpaceSpans.push([
        whiteSpaceFlags(range.style.whiteSpace),
        offset,
        offset + shaped.text.length,
      ]);
    }
    if (chains.at(-1)?.faces !== chain) chains.push({ start: offset, faces: chain });
    if (range.style.hyphens !== 'none') {
      for (const at of shaped.softHyphens) softHyphens.push(offset + at);
    }
    if (range.style.hyphens === 'auto') autoSpans.push([offset, offset + shaped.text.length]);
    if (anyClusters) {
      const starts = shaped.clusterStarts;
      const count = starts ? starts.length - 1 : shaped.text.length;
      for (let k = 0; k < count; k++) clusterStarts.push(offset + (starts ? (starts[k] ?? 0) : k));
    }
    for (const index of shaped.fontAt) faceAt.push(toFace[index] ?? 0);
    text += shaped.text;
    for (const char of shaped.replaced) replaced.add(char);
    for (const char of shaped.missing) missing.add(char);
  }
  if (anyClusters) clusterStarts.push(text.length);
  return {
    text,
    faces,
    faceAt: Uint16Array.from(faceAt),
    chains,
    ...(anyClusters && { clusterStarts }),
    replaced: [...replaced],
    missing: [...missing],
    softBreaks: softBreaksIn(softHyphens, 0, text.length),
    ...(anyAuto && {
      autoAt: autoSpans.reduce(
        (at, [from, to]) => at.fill(1, from, to),
        new Uint8Array(text.length),
      ),
    }),
    ...(textFace.size > 0 && { textFace }),
    ...(anyWhiteSpace && {
      whiteSpaceAt: whiteSpaceSpans.reduce(
        (at, [flags, from, to]) => at.fill(flags, from, to),
        new Uint8Array(text.length),
      ),
    }),
  };
}

/** The soft hyphen offsets strictly inside `(from, to)`, each once. */
function softBreaksIn(offsets: readonly number[], from: number, to: number): number[] {
  const breaks: number[] = [];
  for (const at of offsets) {
    if (at > from && at < to && breaks.at(-1) !== at) breaks.push(at);
  }
  return breaks;
}

/**
 * `layoutText` for a paragraph made of ranges in different styles, such as text with pdf-spans.
 * The paragraph breaks as one text, so a range boundary is not a break opportunity; each range is
 * measured in its own fonts and size. `paragraph` gives the line height and the line limit.
 */
export function layoutRanges(
  ranges: readonly TextRange[],
  paragraph: ParagraphStyle,
  maxWidth: number,
  metrics: FontMetrics,
  warn: (chars: string[]) => void = () => undefined,
  cache: TextMeasureCache = new TextMeasureCache(),
  diagnostics?: { readonly onNoWrapCheck?: () => void },
): TextBlock {
  assertTextSize(ranges);
  const text = ranges.length === 1 ? (ranges[0]?.text ?? '') : ranges.map((r) => r.text).join('');
  const rangesKey = ranges.map(rangeKey).join(';');
  const make = (maxLines: number) => (): CachedBlock => {
    const shaped = shapeRanges(ranges, metrics);
    const widthOfs = shaped.faces.map((face) => {
      const spacing = face.letterSpacing;
      if (face.emoji) return (chunk: string) => (face.size + spacing) * graphemeCount(chunk);
      if (!spacing) return cache.widthOf(metrics, face.font, face.size);
      const widthOf = cache.widthOf(metrics, face.font, face.size, false);
      return (chunk: string) => widthOf(chunk) + spacing * graphemeCount(chunk);
    });
    const ellipses = new Map<string, EllipsisGlyph>();
    const missing = new Set(shaped.missing);
    const hyphens = shaped.faces.map((face) =>
      covers(face.font, HYPHEN, metrics) ? HYPHEN : HYPHEN_MINUS,
    );
    const hyphenPoints =
      shaped.autoAt && cache.canHyphenate()
        ? (word: string) => cache.hyphenPoints(word)
        : undefined;
    return {
      block: breakLines(
        shaped,
        paragraph.lineHeight,
        maxWidth,
        widthOfs,
        maxLines,
        {
          glyphAt: (face, at) => {
            const chain = chainAt(shaped.chains, at);
            const key = `${String(face)} ${String(chain)}`;
            let glyph = ellipses.get(key);
            if (!glyph) {
              glyph = ellipsisFor(shaped, face, shaped.chains[chain]?.faces ?? [face], metrics);
              ellipses.set(key, glyph);
            }
            return glyph;
          },
          onMissing: () => {
            missing.add(ELLIPSIS);
          },
        },
        { glyphs: hyphens, ...(hyphenPoints && { points: hyphenPoints }) },
        diagnostics?.onNoWrapCheck,
      ),
      replaced: shaped.replaced,
      missing: [...missing],
    };
  };
  const blockOf = (maxLines: number): CachedBlock =>
    cache.block(
      text,
      `${rangesKey} ${String(paragraph.lineHeight)} ${String(maxWidth)} ${String(maxLines)}`,
      make(maxLines),
    );
  const maxLines = paragraph.maxLines ?? Infinity;
  let result = blockOf(maxLines);
  const limit = paragraph.heightLimit;
  // With one line kept, the first line is kept whatever the height.
  if (limit != null && maxLines > 1) {
    // The lines before a cut do not depend on the line limit, so the ones kept are those that fit
    // the height in the full layout: laid out again with their count, the last of them is cut.
    // Counted on uncut lines, since a cut line can lose its tallest run: one line past max-lines
    // is enough, as only a count below max-lines changes anything.
    const { lines } = (maxLines === Infinity ? result : blockOf(maxLines + 1)).block;
    const fitting = lines.filter((line) => line.y + line.height <= limit + HEIGHT_SLACK).length;
    const kept = Math.max(fitting, 1);
    if (fitting < lines.length && kept < maxLines) result = blockOf(kept);
  }
  const { block, replaced, missing } = result;
  if (replaced.length > 0) warn([...replaced]);
  if (missing.length > 0)
    ranges.find((range) => range.fonts?.missing)?.fonts?.missing?.([...missing]);
  return block;
}

/** The ellipsis a cut line ends with after a character of one face, and the face it is drawn in. */
interface EllipsisGlyph {
  readonly text: string;
  readonly face: number;
  /** No font of the list has it: it is drawn as the first font's fallback and reported. */
  readonly missing?: boolean;
}

/** How a cut line ends, and what to call when a missing ellipsis is drawn. */
interface LineEllipsis {
  /** The ellipsis after a character of face `face` at offset `at`; the same object for the same pair. */
  readonly glyphAt: (face: number, at: number) => EllipsisGlyph;
  readonly onMissing: () => void;
}

/**
 * The ellipsis after a character of face `index`: `…` in that face if its font has it, else in the
 * first font of its `font-family` list that has it; failing that `...` the same way. When no font
 * of the list has either, `…` in the first font, reported as missing like any other character.
 */
function ellipsisFor(
  shaped: ShapedRanges,
  index: number,
  chain: readonly number[],
  metrics: FontMetrics,
): EllipsisGlyph {
  const has = (face: number, glyph: string): boolean => {
    const font = shaped.faces[face]?.font;
    return font !== undefined && covers(font, glyph, metrics);
  };
  for (const text of [ELLIPSIS, ELLIPSIS_DOTS]) {
    const face = has(index, text) ? index : chain.find((other) => has(other, text));
    if (face !== undefined) return { text, face };
  }
  return { text: ELLIPSIS, face: chain[0] ?? index, missing: true };
}

/** How a line may end inside a word. */
interface LineHyphenation {
  /** The hyphen each face draws at the end of a hyphenated line. */
  readonly glyphs: readonly string[];
  /** The hyphenation function's break offsets in a word, for `hyphens: auto` text. */
  readonly points?: (word: string) => readonly number[];
}

/**
 * The lines of the shaped text in `maxWidth`; see `layoutText`. Past `maxLines`, the last line is
 * shortened until its text plus the ellipsis after its last face fits.
 */
function breakLines(
  shaped: ShapedRanges,
  lineHeight: number,
  maxWidth: number,
  widthOfs: readonly ((chunk: string) => number)[],
  maxLines: number,
  ellipsis: LineEllipsis,
  hyphenation: LineHyphenation,
  onNoWrapCheck?: () => void,
): TextBlock {
  const {
    text: collapsed,
    faces,
    faceAt: fontAt,
    clusterStarts,
    softBreaks,
    autoAt,
    whiteSpaceAt,
  } = shaped;
  // An ellipsis after an emoji is drawn in the text face around the emoji.
  const textFaceOf = (index: number): number => shaped.textFace?.get(index) ?? index;
  const length = collapsed.length;
  const widthIn = (font: number, chunk: string): number => (widthOfs[font] ?? (() => 0))(chunk);

  // Where a word may be cut at the box edge: between grapheme clusters, or anywhere when every
  // unit is its own cluster.
  const cut = clusterStarts ? (k: number) => clusterStarts[k] ?? length : (k: number) => k;
  const cutIndex = clusterStarts
    ? (position: number) => lastWhere(0, clusterStarts.length - 1, (k) => cut(k) <= position)
    : (position: number) => position;

  // prefix[i] is the summed width of the clusters that end by unit i; a cluster's width sits on
  // its last unit.
  const prefix = new Float64Array(length + 1);
  for (let k = 0; cut(k) < length; k++) {
    const from = cut(k);
    const to = cut(k + 1);
    for (let i = from + 1; i < to; i++) prefix[i] = prefix[from] ?? 0;
    // A tab's width depends on where it lands, so the guess leaves it out; measuring adds it.
    const unit = collapsed.charCodeAt(from);
    const width =
      unit === TAB || unit === LINE_FEED
        ? 0
        : widthIn(fontAt[from] ?? 0, collapsed.slice(from, to));
    prefix[to] = (prefix[from] ?? 0) + width;
  }
  const noWrapAt = (at: number): boolean => {
    onNoWrapCheck?.();
    return ((whiteSpaceAt?.[at] ?? 0) & NO_WRAP) !== 0;
  };
  const keepsSpacesAt = (at: number): boolean => ((whiteSpaceAt?.[at] ?? 0) & KEEP_SPACES) !== 0;
  // Prefix counts make range checks constant-time, even when a long word wraps into many lines.
  const noWrapPrefix = whiteSpaceAt ? new Uint32Array(length + 1) : undefined;
  if (noWrapPrefix)
    for (let i = 0; i < length; i++)
      noWrapPrefix[i + 1] = (noWrapPrefix[i] ?? 0) + Number(noWrapAt(i));
  const hasNoWrap = (from: number, to: number): boolean =>
    (noWrapPrefix?.[to] ?? 0) > (noWrapPrefix?.[from] ?? 0);
  const forcedAt = (position: number): boolean => collapsed.charCodeAt(position - 1) === LINE_FEED;
  // A break inside text that does not wrap is dropped; a kept line break always stays.
  const breaks =
    length === 0
      ? []
      : breakPositions(collapsed).filter(
          (position) => position === length || forcedAt(position) || !noWrapAt(position - 1),
        );
  // Indices in `breaks` of the kept line breaks, then of the text's end.
  const forced = breaks.flatMap((position, index) =>
    forcedAt(position) || position === length ? [index] : [],
  );

  /**
   * `[start, end)` split where the face changes, each piece measured in its own face. `start` is
   * the start of a line: a tab moves to the next stop from there, every 8 spaces of its face, and
   * to the one after when less than half a space is left, as in CSS. `width` is where the last
   * run or tab ends: a tab is not a run, so a tab at the end still counts.
   */
  const placeRuns = (start: number, end: number): { runs: TextRun[]; width: number } => {
    const runs: TextRun[] = [];
    let x = 0;
    for (let from = start; from < end;) {
      const index = fontAt[from] ?? 0;
      const unit = collapsed.charCodeAt(from);
      if (unit === TAB || unit === LINE_FEED) {
        if (unit === TAB) {
          const space = widthIn(index, ' ');
          const stop = space * TAB_SIZE;
          if (stop > 0) {
            let next = (Math.floor(x / stop) + 1) * stop;
            if (next - x < space / 2) next += stop;
            x = next;
          }
        }
        from++;
        continue;
      }
      let to = from + 1;
      while (to < end && fontAt[to] === index) {
        const next = collapsed.charCodeAt(to);
        if (next === TAB || next === LINE_FEED) break;
        to++;
      }
      const text = collapsed.slice(from, to);
      const width = widthIn(index, text);
      const face = faces[index] ?? faces[0];
      if (face) runs.push({ ...face, text, x, width });
      x += width;
      from = to;
    }
    return { runs, width: x };
  };
  const runsOf = (start: number, end: number): TextRun[] => placeRuns(start, end).runs;
  const widthOfRange = (start: number, end: number): number => placeRuns(start, end).width;

  /** `end` without the spaces and the line break before it, down to `start`. */
  const keptEnd = (start: number, end: number): number => {
    let kept = end;
    while (kept > start) {
      const unit = collapsed.charCodeAt(kept - 1);
      if (unit !== SPACE && unit !== LINE_FEED) break;
      kept--;
    }
    return kept;
  };
  /** The ellipsis after `[start, end)`: after its last kept character, or the one at `fallback`. */
  const ellipsisAfter = (start: number, end: number, fallback: number): EllipsisGlyph => {
    const kept = keptEnd(start, end);
    const at = kept > start ? kept - 1 : fallback;
    return ellipsis.glyphAt(textFaceOf(fontAt[at] ?? 0), at);
  };
  /** The runs of `[start, end)` without its trailing spaces, then `glyph`. */
  const runsWithEllipsis = (start: number, end: number, glyph: EllipsisGlyph): TextRun[] => {
    const kept = keptEnd(start, end);
    const runs = runsOf(start, kept);
    const face = faces[glyph.face] ?? faces[0];
    const last = runs.at(-1);
    if (last && fontAt[kept - 1] === glyph.face) {
      const text = last.text + glyph.text;
      runs[runs.length - 1] = { ...last, text, width: widthIn(glyph.face, text) };
    } else if (face) {
      const x = last ? last.x + last.width : 0;
      runs.push({ ...face, text: glyph.text, x, width: widthIn(glyph.face, glyph.text) });
    }
    return runs;
  };

  /**
   * The runs of `[start, end)`, then the hyphen of the face of its last character. After an emoji,
   * whose run is drawn as images, the hyphen is a run of its own in the text face around it.
   */
  const runsWithHyphen = (start: number, end: number): TextRun[] => {
    const runs = runsOf(start, end);
    const last = runs.at(-1);
    const index = textFaceOf(fontAt[end - 1] ?? 0);
    const hyphen = hyphenation.glyphs[index] ?? HYPHEN_MINUS;
    const face = faces[index];
    if (last?.emoji && face) {
      runs.push({ ...face, text: hyphen, x: last.x + last.width, width: widthIn(index, hyphen) });
    } else if (last) {
      const text = last.text + hyphen;
      runs[runs.length - 1] = { ...last, text, width: widthIn(index, text) };
    }
    return runs;
  };

  // Where each word (`[from, to)` between break opportunities) may end a line with a hyphen.
  const pointsByWord = new Map<number, readonly number[]>();
  const autoPoints = (from: number, to: number): number[] => {
    const points: number[] = [];
    const ask = hyphenation.points;
    if (!ask || !autoAt) return points;
    for (const match of collapsed.slice(from, to).matchAll(/[\p{L}\p{M}]+/gu)) {
      const word = match[0];
      const at = from + match.index;
      // One scan per word: the points come in order, so an index walks the cluster starts.
      const starts = graphemeStarts(word);
      const letters = starts.length;
      if (letters < HYPHENATE_MIN_WORD) continue;
      let before = 0;
      for (const point of ask(word)) {
        while (before < letters && (starts[before] ?? word.length) < point) before++;
        // Never inside a grapheme cluster: before a combining mark or a surrogate pair's second half.
        if (starts[before] !== point) continue;
        if (before < HYPHENATE_MIN_SIDE || letters - before < HYPHENATE_MIN_SIDE) continue;
        if (autoAt[at + point - 1] && autoAt[at + point]) points.push(at + point);
      }
    }
    return points;
  };
  const hyphenPointsOf = (from: number, to: number): readonly number[] => {
    let points = pointsByWord.get(from);
    if (!points) {
      const first =
        lastWhere(0, softBreaks.length - 1, (i) => (softBreaks[i] ?? length) <= from) + 1;
      const manual: number[] = [];
      for (let i = first; i < softBreaks.length && (softBreaks[i] ?? length) < to; i++) {
        manual.push(softBreaks[i] ?? length);
      }
      // A word with soft hyphens breaks only at them, as in CSS.
      points = manual.length > 0 ? manual : autoPoints(from, to);
      pointsByWord.set(from, points);
    }
    return points;
  };

  /**
   * The end of the text to draw for a line `[start, end)`: a line break, a collapsed trailing space
   * and the spaces and tabs that hang under `pre-wrap` are not drawn. Under `pre`, they are.
   */
  const drawnEnd = (start: number, end: number): number => {
    let drawn = end;
    if (drawn > start && collapsed.charCodeAt(drawn - 1) === LINE_FEED) drawn--;
    if (!whiteSpaceAt)
      return drawn > start && collapsed.charCodeAt(drawn - 1) === SPACE ? drawn - 1 : drawn;
    while (
      drawn > start &&
      (collapsed.charCodeAt(drawn - 1) === SPACE || collapsed.charCodeAt(drawn - 1) === TAB) &&
      !(keepsSpacesAt(drawn - 1) && noWrapAt(drawn - 1))
    ) {
      drawn--;
      if (!keepsSpacesAt(drawn)) break;
    }
    return drawn;
  };
  const guess = (start: number, end: number): number =>
    (prefix[drawnEnd(start, end)] ?? 0) - (prefix[start] ?? 0);
  const measure = (start: number, end: number): number => widthOfRange(start, drawnEnd(start, end));
  const fits = (start: number, end: number): boolean => measure(start, end) <= maxWidth;

  /** The largest end in `[low, high]` that fits, given that `low` fits and `high` does not. */
  const narrow = (low: number, high: number, endOf: (index: number) => number, start: number) =>
    endOf(lastWhere(low, high - 1, (index) => fits(start, endOf(index))));

  // Kerning mostly narrows text, so a line can hold a little more than its character sum says.
  const guessLimit = maxWidth * KERNING_SLACK;

  const lines: TextLine[] = [];
  let top = 0;
  let start = 0;
  let nextBreak = 0;
  let nextForced = 0;
  while (start < length) {
    // A piece can hold an inner space (no break before some punctuation): no line starts with one,
    // unless its spaces are kept.
    if (collapsed.charCodeAt(start) === SPACE && !keepsSpacesAt(start)) {
      start++;
      continue;
    }
    while ((breaks[nextBreak] ?? length) <= start) nextBreak++;
    const firstEnd = breaks[nextBreak] ?? length;
    // The line ends at the next kept line break at the latest.
    while ((breaks[forced[nextForced] ?? breaks.length] ?? length) <= start) nextForced++;
    const lastBreak = forced[nextForced] ?? breaks.length - 1;
    const hardEnd = breaks[lastBreak] ?? length;

    // Whole words: the last break whose summed width fits, checked and narrowed by measuring.
    const lastGuess = lastWhere(
      nextBreak,
      lastBreak,
      (index) => guess(start, breaks[index] ?? length) <= guessLimit,
    );
    let end = -1;
    if (lastGuess >= nextBreak) {
      const guessEnd = breaks[lastGuess] ?? length;
      if (fits(start, guessEnd)) end = guessEnd;
      else if (fits(start, firstEnd))
        end = narrow(nextBreak, lastGuess, (i) => breaks[i] ?? length, start);
    }

    // The word that does not fit: the line ends inside it, with a hyphen, if a piece fits.
    let hyphenated = false;
    if (end < hardEnd && (softBreaks.length > 0 || autoAt)) {
      const from = end < 0 ? start : end;
      let next = nextBreak;
      while ((breaks[next] ?? length) <= from) next++;
      const wordStart = next > 0 ? (breaks[next - 1] ?? 0) : 0;
      const wordEnd = breaks[next] ?? length;
      const all = hyphenPointsOf(wordStart, wordEnd);
      const points = whiteSpaceAt ? all.filter((point) => !noWrapAt(point - 1)) : all;
      const lastFitting = lastWhere(0, points.length - 1, (i) => {
        const point = points[i] ?? length;
        return (
          point <= from ||
          runsWithHyphen(start, point).reduce((sum, run) => sum + run.width, 0) <= maxWidth
        );
      });
      const point = points[lastFitting];
      if (point !== undefined && point > from) {
        end = point;
        hyphenated = true;
      }
    }

    if (end < 0 && whiteSpaceAt && hasNoWrap(start, firstEnd)) {
      // Text that does not wrap is never cut at the box edge: it overflows.
      end = firstEnd;
    } else if (end < 0) {
      // The first word is wider than the box: split it after the last cluster that fits.
      const first = cutIndex(start);
      const lastCut = lastWhere(
        first + 1,
        cutIndex(firstEnd),
        (k) => guess(start, cut(k)) <= guessLimit,
      );
      const guessCut = Math.max(lastCut, first + 1);
      const guessEnd = cut(guessCut);
      if (fits(start, guessEnd) || guessCut === first + 1) end = guessEnd;
      else if (fits(start, cut(first + 1))) end = narrow(first + 1, guessCut, cut, start);
      else end = cut(first + 1);
    }

    const placed = hyphenated ? undefined : placeRuns(start, drawnEnd(start, end));
    let runs = placed?.runs ?? runsWithHyphen(start, end);
    // The paragraph's ends are trimmed, so anything after `end` is text that gets cut.
    const clamped = lines.length + 1 >= maxLines && end < length;
    if (clamped) {
      const fallback = Math.max(drawnEnd(start, end) - 1, 0);
      const widthWith = (k: number, glyph: EllipsisGlyph): number =>
        runsWithEllipsis(start, cut(k), glyph).reduce((sum, run) => sum + run.width, 0);
      // The ellipsis follows the face and font list of the last kept character, so a cut that ends
      // in a smaller face can fit where a shorter one did not. With the ellipsis fixed, width only
      // grows with the cut, so each ellipsis gets its own search over the cuts that end in it.
      const cutsByGlyph = new Map<EllipsisGlyph, number[]>();
      for (let k = cutIndex(start); k <= cutIndex(drawnEnd(start, end)); k++) {
        const glyph = ellipsisAfter(start, cut(k), fallback);
        const cuts = cutsByGlyph.get(glyph) ?? [];
        cuts.push(k);
        cutsByGlyph.set(glyph, cuts);
      }
      let best = -1;
      let bestGlyph: EllipsisGlyph | undefined;
      for (const [glyph, cuts] of cutsByGlyph) {
        const i = lastWhere(0, cuts.length - 1, (j) => widthWith(cuts[j] ?? 0, glyph) <= maxWidth);
        const k = cuts[i] ?? -1;
        if (k > best) [best, bestGlyph] = [k, glyph];
      }
      // A box narrower than the ellipsis gets an empty line rather than one that overflows.
      runs = bestGlyph ? runsWithEllipsis(start, cut(best), bestGlyph) : [];
      if (bestGlyph?.missing) ellipsis.onMissing();
    }
    // An empty cut line keeps the height of the text it replaces, and an empty line between kept
    // line breaks the height of its line break's face.
    const drawn = runs.length > 0 ? runs : runsOf(start, drawnEnd(start, end));
    const breakFace = faces[fontAt[start] ?? 0];
    const sized: readonly Pick<Face, 'size' | 'ascent' | 'descent' | 'shift'>[] =
      drawn.length > 0 || !breakFace ? drawn : [breakFace];
    let size = 0;
    // A negative half-leading can put the baseline above every run's ascent.
    let ascent = sized.length > 0 ? -Infinity : 0;
    for (const run of sized) {
      size = Math.max(size, run.size);
      // Half-leading: half of what the line height adds to the content goes above it, and it is
      // negative when the line height is smaller.
      const leading = run.size * lineHeight - run.ascent - run.descent;
      ascent = Math.max(ascent, run.ascent + leading / 2);
    }
    const box = growForShifts(sized, lineHeight, size * lineHeight, ascent);
    lines.push({
      text: runs.map((run) => run.text).join(''),
      width: placed && !clamped ? placed.width : runsWidth(runs),
      y: top,
      height: box.height,
      ascent: box.ascent,
      // The text is trimmed, so only the last line reaches its end.
      last: end === length || clamped || forcedAt(end),
      runs,
    });
    top += box.height;
    if (clamped) break;
    start = end;
  }

  return {
    lines,
    width: lines.reduce((widest, line) => Math.max(widest, line.width), 0),
    height: top,
  };
}

/** Where the last run of a line ends: past the tabs between runs, which are not runs. */
function runsWidth(runs: readonly TextRun[]): number {
  const last = runs.at(-1);
  return last ? last.x + last.width : 0;
}

/**
 * The line's height and baseline, grown as CSS grows a line box when a run moved by
 * `vertical-align` sticks out above its baseline or below its bottom. A run's box is the one
 * half-leading gives it, `font-size × line-height` around its ascent and descent, moved by its shift.
 */
function growForShifts(
  runs: readonly Pick<TextRun, 'size' | 'ascent' | 'descent' | 'shift'>[],
  lineHeight: number,
  height: number,
  ascent: number,
): { height: number; ascent: number } {
  let above = ascent;
  // Unshifted runs that overflow a short line box keep overflowing it, as before.
  const room = height - ascent;
  let below = room;
  for (const run of runs) {
    if (!run.shift) continue;
    const halfLeading = (run.size * lineHeight - run.ascent - run.descent) / 2;
    above = Math.max(above, run.ascent + halfLeading + run.shift);
    below = Math.max(below, run.descent + halfLeading - run.shift);
  }
  return { height: height + (above - ascent) + (below - room), ascent: above };
}

/** A Yoga measure function (`node.setMeasureFunc`) for the text. */
export function measureText(
  text: string,
  style: TextStyle,
  metrics: FontMetrics,
  cache: TextMeasureCache = new TextMeasureCache(),
  fonts?: TextFonts,
): (width: number, widthMode: number) => { width: number; height: number } {
  return measureRanges([{ text, style, ...(fonts && { fonts }) }], style, metrics, cache);
}

/** `measureText` for a paragraph made of ranges; see `layoutRanges`. */
export function measureRanges(
  ranges: readonly TextRange[],
  paragraph: ParagraphStyle,
  metrics: FontMetrics,
  cache: TextMeasureCache = new TextMeasureCache(),
): (width: number, widthMode: number) => { width: number; height: number } {
  assertTextSize(ranges);
  // Warnings are left to the layout that draws the text.
  const quiet = ranges.map(({ text, style, fonts, emoji }) => ({
    text,
    style,
    ...(fonts && { fonts: { chain: fonts.chain } }),
    ...(emoji && { emoji }),
  }));
  return (width, widthMode) => {
    const maxWidth = widthMode === MEASURE_MODE_UNDEFINED ? Infinity : width;
    const block = layoutRanges(quiet, paragraph, maxWidth, metrics, undefined, cache);
    return { width: block.width, height: block.height };
  };
}
