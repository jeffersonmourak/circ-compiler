// What the step list says beside each step, and above the steps of one message.
//
// The boards put a result beside a step: the lines a change added and took
// away, the errors a check found, the files a read listed. A file read in more
// than one page says which part each read covered. Everything here is pure, so
// the words are tested without a page.
import type { CompileCheck } from './loop.ts';

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const linesOf = (text: string): string[] => (text === '' ? [] : text.replace(/\n$/, '').split('\n'));

/** Lines added and removed between two texts. A file that did not exist, or no longer does, is null. */
export function lineDelta(before: string | null, after: string | null): { added: number; removed: number } {
  let a = linesOf(before ?? '');
  let b = linesOf(after ?? '');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  a = a.slice(start, a.length - end);
  b = b.slice(start, b.length - end);
  // A very large middle is counted as replaced whole: the exact figure is not worth the time.
  if (a.length * b.length > 250_000) return { added: b.length, removed: a.length };
  let row = new Array<number>(b.length + 1).fill(0);
  for (const line of a) {
    const next = [0];
    for (let j = 1; j <= b.length; j += 1) next.push(line === b[j - 1] ? row[j - 1]! + 1 : Math.max(row[j]!, next[j - 1]!));
    row = next;
  }
  const common = row[b.length]!;
  return { added: b.length - common, removed: a.length - common };
}

/** The files an update names, before and after it: `after` is the name a renamed file ends with. */
export function touchedFiles(input: Record<string, unknown>): { before: string; after: string | null }[] {
  const operations = Array.isArray(input.operations) ? input.operations.filter(isRecord) : [];
  const out = new Map<string, { before: string; after: string | null }>();
  for (const op of operations) {
    if (typeof op.name !== 'string') continue;
    // A later operation on a file already renamed or made goes by its current name.
    const known = [...out.values()].find((file) => file.after === op.name);
    const file = known ?? { before: op.name, after: op.name };
    if (!known) out.set(op.name, file);
    if (op.kind === 'rename' && typeof op.newName === 'string') file.after = op.newName;
    if (op.kind === 'delete') file.after = null;
  }
  return [...out.values()];
}

export const describeDelta = (delta: { added: number; removed: number }): string | null => (delta.added === 0 && delta.removed === 0 ? null : `+${delta.added} −${delta.removed}`);

const describeCounts = (errors: number, warnings: number): string => (errors === 0 && warnings === 0 ? '0 problems' : warnings === 0 ? count(errors, 'error') : `${count(errors, 'error')} · ${count(warnings, 'warning')}`);

/** The check that follows a change, as the boards word it. */
export function describeCheck(check: CompileCheck): { name: string; result: string | null } {
  if (check.unavailable) return { name: `not checked: ${check.unavailable}`, result: null };
  return { name: 'compile and check', result: describeCounts(check.errors, check.warnings) };
}

/** Which part of a file a read covered, or null when it covered all of it.
 *  `pageSize` is the length of an earlier page of the same file, when one was
 *  read: the last page is shorter and cannot say how many there were. */
export function describeReadPart(chunk: { offset: number; endOffset: number; totalCodeUnits: number; eof: boolean }, pageSize?: number): string | null {
  if (chunk.offset === 0 && chunk.eof) return null;
  const size = Math.max(1, chunk.eof ? pageSize ?? chunk.offset : chunk.endOffset - chunk.offset);
  const parts = Math.max(2, Math.ceil(chunk.totalCodeUnits / size));
  const part = chunk.eof ? parts : Math.min(parts, Math.floor(chunk.offset / size) + 1);
  return `part ${part} of ${parts}`;
}

/** What goes beside a step that ran: null for a tool whose result has nothing worth a glance. */
export function describeResult(name: string, data: unknown, more: { delta?: { added: number; removed: number } | null; pageSize?: number } = {}): string | null {
  if (name === 'circ_update_project') return more.delta ? describeDelta(more.delta) : null;
  if (!isRecord(data)) return null;
  if (name === 'circ_read_file' && typeof data.offset === 'number' && typeof data.endOffset === 'number' && typeof data.totalCodeUnits === 'number') return describeReadPart({ offset: data.offset, endOffset: data.endOffset, totalCodeUnits: data.totalCodeUnits, eof: data.eof === true }, more.pageSize);
  if (name === 'circ_read_project' && Array.isArray(data.files)) return count(data.files.length, 'file');
  if (name === 'circ_list_projects' && Array.isArray(data.projects)) return count(data.projects.length, 'project');
  if (name === 'circ_get_diagnostics' && isRecord(data.counts) && typeof data.counts.errors === 'number' && typeof data.counts.warnings === 'number') return describeCounts(data.counts.errors, data.counts.warnings);
  if (name === 'circ_get_truth_table' && Array.isArray(data.rows)) return count(data.rows.length, 'row');
  return null;
}

/** The line above the steps of one message: how many, and whether they are still going. */
export function describeWork(state: 'working' | 'worked' | 'stopped', tools: number, seconds = 0): string {
  const n = count(tools, 'tool');
  return state === 'working' ? `Working · ${n}` : state === 'stopped' ? `Stopped · ${n}` : `Worked for ${Math.max(1, Math.round(seconds))} s · ${n}`;
}
