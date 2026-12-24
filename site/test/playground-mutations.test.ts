import { describe, expect, test } from 'bun:test';
import { planMutations } from '../src/scripts/playground-mutations.ts';

describe('playground mutations', () => {
  test('ordered_file_mutations_are_atomic', () => {
    const files = [{ name: 'dep.circ', body: 'input a\n' }, { name: 'main.circ', body: 'import dep\n' }];
    const result = planMutations(files, 'main.circ', [
      { kind: 'rename', name: 'dep.circ', newName: 'part.circ' },
      { kind: 'delete', name: 'missing.circ' },
    ]);
    expect(result.ok).toBe(false);
    expect(files).toEqual([{ name: 'dep.circ', body: 'input a\n' }, { name: 'main.circ', body: 'import dep\n' }]);
  });

  test('text_edits_use_utf16_exclusive_ranges', () => {
    const result = planMutations([{ name: 'main.circ', body: 'a😀b' }], 'main.circ', [{ kind: 'edit', name: 'main.circ', edits: [{ from: 1, to: 3, text: 'x' }, { from: 3, to: 4, text: 'y' }] }]);
    expect(result).toMatchObject({ ok: true, value: { files: [{ name: 'main.circ', body: 'axy' }] } });
    const split = planMutations([{ name: 'main.circ', body: 'a😀b' }], 'main.circ', [{ kind: 'edit', name: 'main.circ', edits: [{ from: 2, to: 3, text: '' }] }]);
    expect(split.ok).toBe(false);
  });

  test('replace_rewrites_a_whole_file_without_offsets', () => {
    const files = [{ name: 'dep.circ', body: 'input a\n' }, { name: 'main.circ', body: '// Start here.\n' }];
    const result = planMutations(files, 'main.circ', [{ kind: 'replace', name: 'main.circ', body: 'input a, b\nand g(a = a, b = b)\noutput y(in = g.out)\n' }]);
    expect(result).toMatchObject({ ok: true, value: { changed: true, created: [], deleted: [], files: [{ name: 'dep.circ', body: 'input a\n' }, { name: 'main.circ', body: 'input a, b\nand g(a = a, b = b)\noutput y(in = g.out)\n' }] } });
    // The same text is no change; an absent file is not created by a replace.
    expect(planMutations(files, 'main.circ', [{ kind: 'replace', name: 'main.circ', body: '// Start here.\n' }])).toMatchObject({ ok: true, value: { changed: false } });
    const missing = planMutations(files, 'main.circ', [{ kind: 'replace', name: 'other.circ', body: 'x' }]);
    expect(missing).toMatchObject({ ok: false, error: { operation: 0, file: 'other.circ', reason: 'file does not exist; create it with { kind: "create", name, body }' } });
    const noBody = planMutations(files, 'main.circ', [{ kind: 'replace', name: 'main.circ' } as never]);
    expect(noBody).toMatchObject({ ok: false, error: { reason: 'replace needs body, the whole new text of the file, as well-formed text' } });
    // A replace sees the draft an earlier operation left, like every other kind.
    const chained = planMutations(files, 'main.circ', [{ kind: 'rename', name: 'main.circ', newName: 'root.circ' }, { kind: 'replace', name: 'root.circ', body: 'y\n' }]);
    expect(chained).toMatchObject({ ok: true, value: { files: [{ name: 'dep.circ' }, { name: 'root.circ', body: 'y\n' }] } });
  });

  test('a_range_past_the_end_stops_at_the_end', () => {
    const files = [{ name: 'main.circ', body: '// Start here.\n' }];
    const whole = planMutations(files, 'main.circ', [{ kind: 'edit', name: 'main.circ', edits: [{ from: 0, to: 100000, text: 'input a\n' }] }]);
    expect(whole).toMatchObject({ ok: true, value: { files: [{ name: 'main.circ', body: 'input a\n' }] } });
    const tail = planMutations(files, 'main.circ', [{ kind: 'edit', name: 'main.circ', edits: [{ from: 3, to: 99, text: 'A' }] }]);
    expect(tail).toMatchObject({ ok: true, value: { files: [{ name: 'main.circ', body: '// A' }] } });
    // Both offsets past the end: the text is added at the end.
    const append = planMutations(files, 'main.circ', [{ kind: 'edit', name: 'main.circ', edits: [{ from: 99, to: 120, text: 'input a\n' }] }]);
    expect(append).toMatchObject({ ok: true, value: { files: [{ name: 'main.circ', body: '// Start here.\ninput a\n' }] } });
    // Clamping changes nothing else: a backwards or negative range is still refused, and says why.
    const backwards = planMutations(files, 'main.circ', [{ kind: 'edit', name: 'main.circ', edits: [{ from: 5, to: 2, text: '' }] }]);
    expect(backwards).toMatchObject({ ok: false, error: { reason: 'edit range [5, 2) is not a range: from must be 0 or more and to must not be less than from' } });
    const overlap = planMutations(files, 'main.circ', [{ kind: 'edit', name: 'main.circ', edits: [{ from: 0, to: 5, text: 'a' }, { from: 3, to: 8, text: 'b' }] }]);
    expect(overlap.ok).toBe(false);
    expect(!overlap.ok && overlap.error.reason).toContain('edit range [3, 8) overlaps the range before it');
    expect(files).toEqual([{ name: 'main.circ', body: '// Start here.\n' }]);
  });

  test('a_refusal_says_what_was_wrong', () => {
    const files = [{ name: 'main.circ', body: 'x\n' }];
    const text = planMutations(files, 'main.circ', '[{"kind":"create","name":"a.circ"}]' as never);
    expect(text).toMatchObject({ ok: false, error: { operation: -1, reason: 'operations must be an array of operation objects, not a string of JSON text: pass the array itself' } });
    const kind = planMutations(files, 'main.circ', [{ kind: 'write', name: 'main.circ' } as never]);
    expect(kind).toMatchObject({ ok: false, error: { reason: 'unknown operation kind "write"; the kinds are edit, replace, create, rename and delete' } });
    const empty = planMutations(files, 'main.circ', [{ kind: 'edit', name: 'main.circ', edits: [] }]);
    expect(empty).toMatchObject({ ok: false, error: { reason: 'edit requires at least one range in edits; to replace a whole file use { kind: "replace", name, body }' } });
  });

  test('later_operations_name_the_current_draft', () => {
    const result = planMutations([{ name: 'main.circ', body: 'x\n' }], 'main.circ', [
      { kind: 'rename', name: 'main.circ', newName: 'root.circ' },
      { kind: 'edit', name: 'root.circ', edits: [{ from: 0, to: 1, text: 'y' }] },
    ]);
    expect(result).toMatchObject({ ok: true, value: { files: [{ name: 'root.circ', body: 'y\n' }], renamed: [{ oldName: 'main.circ', newName: 'root.circ' }] } });
  });
});
