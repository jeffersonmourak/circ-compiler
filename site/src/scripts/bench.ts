// The Bench column's arithmetic, apart from the DOM so it can be tested: which
// tab a scroll position belongs to and which pins a filter keeps. The island
// does the reading and the writing.
import { BENCH_SECTIONS, type BenchSection } from '../utils/playground-store.ts';

export { BENCH_SECTIONS, type BenchSection };

/** A section's offset inside the Bench's scroller. */
export interface SectionTop {
  id: BenchSection;
  top: number;
}

/**
 * The section a scroll position reads as: the last one whose head has reached
 * the top of the scroller, within `slack` pixels. At the very end of the
 * scroller the last section wins, since a short one can never reach the top.
 */
export function activeSection(
  tops: readonly SectionTop[],
  scrollTop: number,
  opts: { slack?: number; atEnd?: boolean } = {},
): BenchSection | null {
  if (tops.length === 0) return null;
  if (opts.atEnd && scrollTop > 0) return tops[tops.length - 1].id;
  const line = scrollTop + (opts.slack ?? 8);
  let current = tops[0].id;
  for (const s of tops) {
    if (s.top <= line) current = s.id;
    else break;
  }
  return current;
}

/** True when a pin's name passes the filter: every space-separated term is
 *  somewhere in it, case ignored. An empty filter keeps everything. */
export function matchesFilter(name: string, query: string): boolean {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hay = name.toLowerCase();
  return terms.every((t) => hay.includes(t));
}

/** `3 of 12 pins` while a filter hides some, nothing otherwise. */
export function filterSummary(shown: number, total: number, query: string): string {
  if (!query.trim()) return '';
  if (shown === 0) return `No pin matches “${query.trim()}”.`;
  return `${shown} of ${total} pin${total === 1 ? '' : 's'}`;
}
