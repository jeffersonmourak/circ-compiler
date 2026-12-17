// The Bench column's arithmetic: which tab a scroll position lights, which
// pins a filter keeps.
import { describe, expect, test } from 'bun:test';
import { BENCH_SECTIONS, activeSection, filterSummary, matchesFilter } from '../src/scripts/bench.ts';

describe('the Bench tabs follow the scroller', () => {
  const tops = [
    { id: 'pins', top: 0 },
    { id: 'clock', top: 400 },
    { id: 'faces', top: 560 },
    { id: 'engine', top: 700 },
  ] as const;

  test('the section whose head has reached the top is the lit one', () => {
    expect(activeSection(tops, 0)).toBe('pins');
    expect(activeSection(tops, 391)).toBe('pins');
    // Within the slack the next head counts as there.
    expect(activeSection(tops, 392)).toBe('clock');
    expect(activeSection(tops, 400)).toBe('clock');
    expect(activeSection(tops, 640)).toBe('faces');
  });

  test('the end of the scroller lights the last section, which cannot reach the top', () => {
    expect(activeSection(tops, 610, { atEnd: true })).toBe('engine');
    // A Bench too short to scroll is at its end and at its start at once.
    expect(activeSection(tops, 0, { atEnd: true })).toBe('pins');
  });

  test('no sections, no tab', () => {
    expect(activeSection([], 120)).toBeNull();
  });

  test('the sections are the tabs, in order', () => {
    expect([...BENCH_SECTIONS]).toEqual(['pins', 'clock', 'memory', 'faces', 'engine']);
  });
});

describe('the pin filter', () => {
  test('every term has to be in the name, case ignored', () => {
    expect(matchesFilter('addr_bus', '')).toBe(true);
    expect(matchesFilter('addr_bus', '  ')).toBe(true);
    expect(matchesFilter('addr_bus', 'ADDR')).toBe(true);
    expect(matchesFilter('addr_bus', 'bus addr')).toBe(true);
    expect(matchesFilter('addr_bus', 'bus x')).toBe(false);
  });

  test('the count is said only while a filter is on', () => {
    expect(filterSummary(12, 12, '')).toBe('');
    expect(filterSummary(3, 12, 'a')).toBe('3 of 12 pins');
    expect(filterSummary(1, 1, 'a')).toBe('1 of 1 pin');
    expect(filterSummary(0, 12, ' zz ')).toBe('No pin matches “zz”.');
  });
});
