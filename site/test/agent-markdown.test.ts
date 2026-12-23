import { describe, expect, test } from 'bun:test';
import { parseInline, parseMarkdown, safeHref } from '../src/scripts/agent/markdown.ts';

describe('a reply as rich text', () => {
  test('inline marks: code, bold, italic and links', () => {
    expect(parseInline('`cin` is **new**, *not* wired')).toEqual([
      { kind: 'code', text: 'cin' },
      { kind: 'text', text: ' is ' },
      { kind: 'strong', kids: [{ kind: 'text', text: 'new' }] },
      { kind: 'text', text: ', ' },
      { kind: 'em', kids: [{ kind: 'text', text: 'not' }] },
      { kind: 'text', text: ' wired' },
    ]);
    expect(parseInline('see [the docs](https://example.com/a)')).toEqual([
      { kind: 'text', text: 'see ' },
      { kind: 'link', href: 'https://example.com/a', kids: [{ kind: 'text', text: 'the docs' }] },
    ]);
  });

  test('a name with underscores, a lone star and an unclosed mark stay as written', () => {
    expect(parseInline('carry_in and sum_out')).toEqual([{ kind: 'text', text: 'carry_in and sum_out' }]);
    expect(parseInline('a * b')).toEqual([{ kind: 'text', text: 'a * b' }]);
    expect(parseInline('**unfinished')).toEqual([{ kind: 'text', text: '**unfinished' }]);
    expect(parseInline('`a*b*c`')).toEqual([{ kind: 'code', text: 'a*b*c' }]);
  });

  test('a link that could run something is left as text', () => {
    expect(safeHref('javascript:alert(1)')).toBeNull();
    expect(safeHref('data:text/html,x')).toBeNull();
    expect(safeHref(' https://example.com ')).toBe('https://example.com');
    expect(parseInline('[x](javascript:alert(1))')).toEqual([{ kind: 'text', text: '[x](javascript:alert(1))' }]);
  });

  test('a fenced block keeps its text exactly, marks and all', () => {
    expect(parseMarkdown('Here:\n\n```circ\ninput a\nxor s(a = a.out, b = *b*)\n```\nDone.')).toEqual([
      { kind: 'p', kids: [{ kind: 'text', text: 'Here:' }] },
      { kind: 'code', lang: 'circ', text: 'input a\nxor s(a = a.out, b = *b*)' },
      { kind: 'p', kids: [{ kind: 'text', text: 'Done.' }] },
    ]);
  });

  test('a fence still open, as while a reply arrives, runs to the end', () => {
    expect(parseMarkdown('```\ninput a')).toEqual([{ kind: 'code', lang: '', text: 'input a' }]);
  });

  test('headings, rules and quotes', () => {
    expect(parseMarkdown('## What changed\n\n---\n\n> kept\n> as is')).toEqual([
      { kind: 'heading', level: 2, kids: [{ kind: 'text', text: 'What changed' }] },
      { kind: 'rule' },
      { kind: 'quote', kids: [{ kind: 'p', kids: [{ kind: 'text', text: 'kept\nas is' }] }] },
    ]);
  });

  test('lists, numbered from where they start, with a nested list', () => {
    const [bullets] = parseMarkdown('- one\n- two\n  - inner\n- three');
    expect(bullets).toMatchObject({ kind: 'list', ordered: false });
    if (bullets.kind !== 'list') throw new Error('not a list');
    expect(bullets.items.length).toBe(3);
    expect(bullets.items[1]).toEqual([
      { kind: 'p', kids: [{ kind: 'text', text: 'two' }] },
      { kind: 'list', ordered: false, start: 1, items: [[{ kind: 'p', kids: [{ kind: 'text', text: 'inner' }] }]] },
    ]);
    expect(parseMarkdown('3. c\n4. d')[0]).toMatchObject({ kind: 'list', ordered: true, start: 3 });
    // A paragraph right after a list is its own block.
    expect(parseMarkdown('- a\n\nThen this.').map((block) => block.kind)).toEqual(['list', 'p']);
  });

  test('a truth table written with pipes', () => {
    expect(parseMarkdown('| a | b | sum |\n|---|---|-----|\n| 0 | 1 | `1` |\n| 1 | 1 |')).toEqual([{
      kind: 'table',
      head: [[{ kind: 'text', text: 'a' }], [{ kind: 'text', text: 'b' }], [{ kind: 'text', text: 'sum' }]],
      rows: [
        [[{ kind: 'text', text: '0' }], [{ kind: 'text', text: '1' }], [{ kind: 'code', text: '1' }]],
        [[{ kind: 'text', text: '1' }], [{ kind: 'text', text: '1' }], []],
      ],
    }]);
    // A line with a pipe and no rule under it is a sentence.
    expect(parseMarkdown('a | b')).toEqual([{ kind: 'p', kids: [{ kind: 'text', text: 'a | b' }] }]);
  });

  test('plain text is one paragraph a line break stays in', () => {
    expect(parseMarkdown('First line.\nSecond line.\n\nNext.')).toEqual([
      { kind: 'p', kids: [{ kind: 'text', text: 'First line.\nSecond line.' }] },
      { kind: 'p', kids: [{ kind: 'text', text: 'Next.' }] },
    ]);
  });
});
