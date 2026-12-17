// What a gallery card says about its circuit, and which cards a search keeps.
//
// Pure and DOM-free: the page computes the facts at build time and stamps them
// on each card, and the page's small script asks `matchesCard` which to show.

export const GALLERY_TAGS = ['Multi-bit', 'Memory', 'Feedback', 'Macros'] as const;
export type GalleryTag = (typeof GALLERY_TAGS)[number];

/** Circuits whose point is a loop. Feedback is not a keyword, so the source
 *  cannot say it; the list is short and a new latch is added here. */
const FEEDBACK_SLUGS: ReadonlySet<string> = new Set(['sr-latch']);

const MACROS = /^\s*(?:xor|or|nand|nor|xnor)\b/m;
const MEMORY = /^\s*(?:rom|ram)\b/m;
const WIDTH = /\[\d/;

/** The language features a source uses, in `GALLERY_TAGS` order. */
export function tagsOf(slug: string, source: string): GalleryTag[] {
  const code = stripComments(source);
  const tags: GalleryTag[] = [];
  if (WIDTH.test(code)) tags.push('Multi-bit');
  if (MEMORY.test(code)) tags.push('Memory');
  if (FEEDBACK_SLUGS.has(slug)) tags.push('Feedback');
  if (MACROS.test(code)) tags.push('Macros');
  return tags;
}

export interface CardFacts {
  inputs: number;
  outputs: number;
  lines: number;
}

function stripComments(source: string): string {
  return source.replace(/\/\/.*$/gm, '');
}

/** Root pins and source length. An `input` line declares one or more names;
 *  an `output` line declares one. */
export function factsOf(source: string): CardFacts {
  const code = stripComments(source);
  let inputs = 0;
  for (const m of code.matchAll(/^\s*input(?:\[\d+\])?\s+([^\n]+)$/gm)) {
    inputs += m[1].split(',').filter((name) => name.trim() !== '').length;
  }
  const outputs = [...code.matchAll(/^\s*output\b/gm)].length;
  return { inputs, outputs, lines: source.trim().split('\n').length };
}

export function factsLine(facts: CardFacts): string {
  return `${facts.inputs} in → ${facts.outputs} out · ${facts.lines} ${facts.lines === 1 ? 'line' : 'lines'}`;
}

/** A file size as the download button prints it. */
export function sizeLabel(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

export interface CardIndex {
  level: string;
  tags: readonly string[];
  /** Title, lede and slug, lower-cased. */
  text: string;
}

export interface GalleryFilter {
  query: string;
  /** `'all'` or a tier. */
  level: string;
  /** Every tag here must be on the card. */
  tags: readonly string[];
}

export const NO_FILTER: GalleryFilter = { query: '', level: 'all', tags: [] };

export function isFiltered(filter: GalleryFilter): boolean {
  return filter.query.trim() !== '' || filter.level !== 'all' || filter.tags.length > 0;
}

/** Every word of the query must appear; tiers and tags narrow further. */
export function matchesCard(card: CardIndex, filter: GalleryFilter): boolean {
  if (filter.level !== 'all' && card.level !== filter.level) return false;
  for (const tag of filter.tags) if (!card.tags.includes(tag)) return false;
  const words = filter.query.toLowerCase().split(/\s+/).filter(Boolean);
  return words.every((word) => card.text.includes(word));
}

export function countLabel(shown: number, total: number, filter: GalleryFilter): string {
  if (!isFiltered(filter)) return `${total} ${total === 1 ? 'circuit' : 'circuits'}`;
  return `${shown} of ${total}`;
}

/** The slug to open from the one before or after it, among the shown cards.
 *  Null at either end: the buttons disable rather than wrap. */
export function neighbour(shown: readonly string[], slug: string, step: 1 | -1): string | null {
  const at = shown.indexOf(slug);
  if (at < 0) return null;
  return shown[at + step] ?? null;
}
