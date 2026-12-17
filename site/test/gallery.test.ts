import { describe, expect, test } from 'bun:test';
import { examples } from '../src/content/examples.ts';
import {
  NO_FILTER, countLabel, factsLine, factsOf, isFiltered, matchesCard, neighbour, sizeLabel, tagsOf,
} from '../src/scripts/gallery.ts';

const bySlug = (slug: string) => examples.find((ex) => ex.slug === slug)!;

describe('what a card says about its circuit', () => {
  test('pins are counted from the declarations, lines from the source', () => {
    expect(factsOf('input a, b\nand g(a=a, b=b)\noutput o(in=g.out)\n')).toEqual({ inputs: 2, outputs: 1, lines: 3 });
    expect(factsOf('input[8] a\noutput[8] o(in=a)')).toEqual({ inputs: 1, outputs: 1, lines: 2 });
    // A commented-out declaration declares nothing.
    expect(factsOf('// input x, y\ninput a\n// output z\noutput o(in=a)').inputs).toBe(1);
    expect(factsOf('// output z\ninput a\noutput o(in=a)').outputs).toBe(1);
  });

  test('the half-adder reads 2 in, 2 out', () => {
    const facts = factsOf(bySlug('half-adder').source);
    expect([facts.inputs, facts.outputs]).toEqual([2, 2]);
    expect(factsLine(facts)).toBe(`2 in → 2 out · ${facts.lines} lines`);
    expect(factsLine({ inputs: 1, outputs: 1, lines: 1 })).toBe('1 in → 1 out · 1 line');
  });

  test('tags come from the features a source uses', () => {
    expect(tagsOf('half-adder', bySlug('half-adder').source)).toEqual(['Macros']);
    expect(tagsOf('wide-not', bySlug('wide-not').source)).toEqual(['Multi-bit']);
    expect(tagsOf('rom-lookup', bySlug('rom-lookup').source)).toContain('Memory');
    expect(tagsOf('sr-latch', bySlug('sr-latch').source)).toContain('Feedback');
    expect(tagsOf('inverter-chain', bySlug('inverter-chain').source)).toEqual([]);
    // A word in a comment is not a feature.
    expect(tagsOf('x', '// xor would be shorter\ninput a\noutput o(in=a)')).toEqual([]);
  });

  test('every example gets facts a card can print', () => {
    for (const ex of examples) {
      const facts = factsOf(ex.source);
      expect(facts.inputs).toBeGreaterThan(0);
      expect(facts.outputs).toBeGreaterThan(0);
    }
  });

  test('a size prints in the unit a reader expects', () => {
    expect(sizeLabel(900)).toBe('900 B');
    expect(sizeLabel(64205)).toBe('62.7 KB');
  });
});

describe('which cards a search keeps', () => {
  const card = { level: 'medium', tags: ['Macros'], text: 'half-adder sum = a xor b half-adder' };

  test('nothing set keeps everything', () => {
    expect(isFiltered(NO_FILTER)).toBe(false);
    expect(matchesCard(card, NO_FILTER)).toBe(true);
    expect(countLabel(14, 14, NO_FILTER)).toBe('14 circuits');
  });

  test('every word must appear, in any order and case', () => {
    expect(matchesCard(card, { ...NO_FILTER, query: 'ADDER half' })).toBe(true);
    expect(matchesCard(card, { ...NO_FILTER, query: 'adder latch' })).toBe(false);
    expect(matchesCard(card, { ...NO_FILTER, query: '   ' })).toBe(true);
  });

  test('tier and tags narrow together', () => {
    expect(matchesCard(card, { ...NO_FILTER, level: 'medium' })).toBe(true);
    expect(matchesCard(card, { ...NO_FILTER, level: 'intro' })).toBe(false);
    expect(matchesCard(card, { ...NO_FILTER, tags: ['Macros'] })).toBe(true);
    expect(matchesCard(card, { ...NO_FILTER, tags: ['Macros', 'Memory'] })).toBe(false);
    const filter = { query: 'adder', level: 'all', tags: [] };
    expect(isFiltered(filter)).toBe(true);
    expect(countLabel(4, 14, filter)).toBe('4 of 14');
  });

  test('previous and next stop at the ends of what is shown', () => {
    const shown = ['a', 'b', 'c'];
    expect(neighbour(shown, 'b', 1)).toBe('c');
    expect(neighbour(shown, 'b', -1)).toBe('a');
    expect(neighbour(shown, 'c', 1)).toBeNull();
    expect(neighbour(shown, 'a', -1)).toBeNull();
    expect(neighbour(shown, 'gone', 1)).toBeNull();
  });
});
