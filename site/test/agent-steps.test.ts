// What the step list says beside a step and above the steps of a message.
import { describe, expect, test } from 'bun:test';
import { describeCheck, describeDelta, describeReadPart, describeResult, describeWork, lineDelta, touchedFiles } from '../src/scripts/agent/steps.ts';

const check = (errors: number, warnings: number, unavailable?: string) => ({ built: errors === 0, errors, warnings, diagnostics: [], ...(unavailable ? { unavailable } : {}) }) as never;

describe('lines a change added and took away', () => {
  test('one line changed is one added and one removed', () => {
    expect(lineDelta('a\nb\nc\n', 'a\nB\nc\n')).toEqual({ added: 1, removed: 1 });
  });
  test('lines put in and taken out are counted apart, wherever they are', () => {
    expect(lineDelta('a\nb\nc\nd\n', 'x\na\nc\nd\ny\nz\n')).toEqual({ added: 3, removed: 1 });
  });
  test('a new file is all added, a deleted one all removed, and no change is nothing', () => {
    expect(lineDelta(null, 'a\nb\n')).toEqual({ added: 2, removed: 0 });
    expect(lineDelta('a\nb\nc', null)).toEqual({ added: 0, removed: 3 });
    expect(lineDelta('a\n', 'a\n')).toEqual({ added: 0, removed: 0 });
    expect(describeDelta({ added: 0, removed: 0 })).toBeNull();
    expect(describeDelta({ added: 9, removed: 2 })).toBe('+9 −2');
  });
  test('a very large rewrite is counted whole and still returns', () => {
    const before = Array.from({ length: 900 }, (_, i) => `old ${i}`).join('\n');
    const after = Array.from({ length: 900 }, (_, i) => `new ${i}`).join('\n');
    expect(lineDelta(before, after)).toEqual({ added: 900, removed: 900 });
  });
  test('the files an update names are followed through a rename and a delete', () => {
    expect(touchedFiles({ operations: [{ kind: 'edit', name: 'a.circ', edits: [] }, { kind: 'rename', name: 'b.circ', newName: 'c.circ' }, { kind: 'edit', name: 'c.circ', edits: [] }, { kind: 'delete', name: 'd.circ' }, { kind: 'create', name: 'e.circ' }] })).toEqual([
      { before: 'a.circ', after: 'a.circ' }, { before: 'b.circ', after: 'c.circ' }, { before: 'd.circ', after: null }, { before: 'e.circ', after: 'e.circ' },
    ]);
  });
});

describe('the result beside a step', () => {
  test('a change shows its lines', () => {
    expect(describeResult('circ_update_project', {}, { delta: { added: 7, removed: 3 } })).toBe('+7 −3');
    expect(describeResult('circ_update_project', {}, { delta: { added: 0, removed: 0 } })).toBeNull();
  });
  test('the check after a change is named as on the boards, with what it found', () => {
    expect(describeCheck(check(0, 0))).toEqual({ name: 'compile and check', result: '0 problems' });
    expect(describeCheck(check(0, 1))).toEqual({ name: 'compile and check', result: '0 errors · 1 warning' });
    expect(describeCheck(check(2, 0))).toEqual({ name: 'compile and check', result: '2 errors' });
    expect(describeCheck(check(1, 3))).toEqual({ name: 'compile and check', result: '1 error · 3 warnings' });
    expect(describeCheck(check(0, 0, 'the compiler did not answer'))).toEqual({ name: 'not checked: the compiler did not answer', result: null });
  });
  test('reads and lists say how much they returned', () => {
    expect(describeResult('circ_read_project', { files: [{}, {}] })).toBe('2 files');
    expect(describeResult('circ_read_project', { files: [{}] })).toBe('1 file');
    expect(describeResult('circ_get_diagnostics', { counts: { errors: 1, warnings: 1 } })).toBe('1 error · 1 warning');
    expect(describeResult('circ_get_truth_table', { rows: new Array(8).fill({}) })).toBe('8 rows');
    expect(describeResult('circ_get_status', { project: {} })).toBeNull();
  });
});

describe('which part of a file a read covered', () => {
  test('a file read whole says nothing', () => {
    expect(describeReadPart({ offset: 0, endOffset: 300, totalCodeUnits: 300, eof: true })).toBeNull();
    expect(describeResult('circ_read_file', { offset: 0, endOffset: 300, totalCodeUnits: 300, eof: true })).toBeNull();
  });
  test('a file read in two pages says part 1 of 2, then part 2 of 2', () => {
    expect(describeResult('circ_read_file', { offset: 0, endOffset: 8192, totalCodeUnits: 12000, eof: false })).toBe('part 1 of 2');
    expect(describeResult('circ_read_file', { offset: 8192, endOffset: 12000, totalCodeUnits: 12000, eof: true }, { pageSize: 8192 })).toBe('part 2 of 2');
  });
  test('three pages, and a last page whose first page was not seen', () => {
    expect(describeReadPart({ offset: 8192, endOffset: 16384, totalCodeUnits: 20000, eof: false })).toBe('part 2 of 3');
    expect(describeReadPart({ offset: 16384, endOffset: 20000, totalCodeUnits: 20000, eof: true }, 8192)).toBe('part 3 of 3');
    expect(describeReadPart({ offset: 8192, endOffset: 12000, totalCodeUnits: 12000, eof: true })).toBe('part 2 of 2');
  });
});

describe('the line above the steps', () => {
  test('working, worked and stopped, with the count', () => {
    expect(describeWork('working', 3)).toBe('Working · 3 tools');
    expect(describeWork('working', 1)).toBe('Working · 1 tool');
    expect(describeWork('worked', 4, 7.2)).toBe('Worked for 7 s · 4 tools');
    expect(describeWork('worked', 1, 0.2)).toBe('Worked for 1 s · 1 tool');
    expect(describeWork('stopped', 2)).toBe('Stopped · 2 tools');
  });
});
