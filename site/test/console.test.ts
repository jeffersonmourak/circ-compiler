// The console's pure parts, over plain values.
import { describe, expect, test } from 'bun:test';
import { HistoryRing, LOAD_REFUSAL, MemoryTabFiles, SAVE_REFUSAL, Transcript, commandFor, helpLines, pastedScript, promptEcho, scriptOf } from '../src/scripts/console.ts';
import { parseLine } from '../src/scripts/sim-protocol.ts';
import type { SessionEvent } from '../src/scripts/sim-session.ts';

describe('history is a ring of a hundred lines', () => {
  test('up walks back and stays on the oldest; down returns to the empty prompt', () => {
    const h = new HistoryRing();
    expect(h.up()).toBeNull();
    expect(h.down()).toBeNull();
    h.push('set a 1');
    h.push('get out');
    expect(h.up()).toBe('get out');
    expect(h.up()).toBe('set a 1');
    expect(h.up()).toBe('set a 1');
    expect(h.down()).toBe('get out');
    expect(h.down()).toBe('');
    expect(h.down()).toBeNull();
  });

  test('a submit resets the cursor, blank lines are not kept, and a repeat is kept once', () => {
    const h = new HistoryRing();
    h.push('a');
    h.push('b');
    h.up();
    h.up();
    h.push('c');
    expect(h.up()).toBe('c');
    h.push('');
    expect(h.size).toBe(3);
    h.push('c');
    expect(h.size).toBe(3);
    h.reset();
    expect(h.up()).toBe('c');
  });

  test('the cap drops the oldest', () => {
    const h = new HistoryRing(3);
    for (const l of ['1', '2', '3', '4']) h.push(l);
    expect(h.size).toBe(3);
    expect(h.up()).toBe('4');
    expect(h.up()).toBe('3');
    expect(h.up()).toBe('2');
    expect(h.up()).toBe('2');
  });
});

describe('the transcript keeps its newest lines', () => {
  test('append, cap, clear, last', () => {
    const t = new Transcript(4);
    expect(t.text).toBe('');
    expect(t.last).toBeNull();
    t.append(['a', 'b']);
    t.append([]);
    expect(t.text).toBe('a\nb');
    t.append(['c', 'd', 'e']);
    expect(t.text).toBe('b\nc\nd\ne');
    expect(t.length).toBe(4);
    expect(t.last).toBe('e');
    t.clear();
    expect(t.text).toBe('');
    expect(t.length).toBe(0);
  });

  test('the lines are the text, split', () => {
    const t = new Transcript(3);
    t.append(['a', 'b', 'c', 'd']);
    expect(t.lines).toEqual(['b', 'c', 'd']);
    expect(t.lines).toEqual(t.text.split('\n'));
  });
});

describe('a script is the commands and the comments, nothing else', () => {
  test('echoes lose their mark, comments stay, replies go, order is kept', () => {
    const log = [
      'ready proto=1 pins=3 warnings=0',
      'pin a in 1',
      'pin b in 1',
      'pin out out 1',
      '> set a 1',
      'ok',
      '# a comment the reader typed',
      '> dump all',
      'vals 3',
      'a 0x1 0x1',
      'b 0x0 0x0',
      'out 0x0 0x0',
      '> set zz 1',
      'err E_NOPIN zz',
      '> mem code 0 2',
      'cells 2',
      '0x0 0x10 0xff',
      '0x1 0x21 0xff',
      '# code: image from the memory panel, 4 words',
      '> reset',
      'ok',
      'ready proto=1 pins=3 warnings=0',
      'pin a in 1',
      'diag warning W001 main.circ:2:1 unused',
      '> help',
      '# values: decimal, 0x, 0o or 0b, with _ between digits; replies are 0x hex',
      '> quit',
      'ok bye',
      '# session ended',
    ];
    expect(scriptOf(log)).toEqual([
      'set a 1',
      '# a comment the reader typed',
      'dump all',
      'set zz 1',
      'mem code 0 2',
      '# code: image from the memory panel, 4 words',
      'reset',
      'help',
      '# values: decimal, 0x, 0o or 0b, with _ between digits; replies are 0x hex',
      'quit',
      '# session ended',
    ]);
    // Every line but the help echo parses as a command or a comment.
    for (const line of scriptOf(log)) {
      const r = parseLine(line);
      expect(r.ok || r.reason === 'empty' || line === 'help').toBe(true);
    }
  });

  test('an empty log is an empty script', () => {
    expect(scriptOf([])).toEqual([]);
    expect(scriptOf(['ok', 'ready proto=1 pins=0 warnings=0'])).toEqual([]);
  });
});

describe("the page's file source points at the memory panel", () => {
  test('both ways, with the two messages', () => {
    const files = new MemoryTabFiles();
    expect(files.read('x.bin')).toEqual({ ok: false, error: LOAD_REFUSAL });
    expect(files.write('x.bin', new Uint8Array(1))).toEqual({ ok: false, error: SAVE_REFUSAL });
  });
});

describe('the echo and the help', () => {
  test('an echo cannot read as a reply', () => {
    expect(promptEcho('set a 1')).toBe('> set a 1');
    expect(parseLine(promptEcho('set a 1')).ok).toBe(false);
  });

  test('help is comment lines the protocol ignores, one per verb', () => {
    const lines = helpLines();
    for (const line of lines) {
      expect(line.startsWith('# ')).toBe(true);
      expect(parseLine(line)).toEqual({ ok: false, reason: 'empty' });
    }
    // Two notes lead: how values are written, and what a pasted script does.
    expect(lines[1]).toContain('paste');
    const verbs = lines.slice(2).map((l) => l.slice(2).trim().split(' ')[0]);
    expect(verbs).toEqual(['pins', 'set', 'get', 'dump', 'eval', 'run', 'reset', 'quit', 'faults', 'mems', 'peek', 'poke', 'mem', 'clear', 'load', 'save', 'help']);
  });
});

describe('commandFor spells the protocol line and its reply', () => {
  const session = {
    pins: [
      { name: 'a', id: 0, width: 4, kind: 'in' as const },
      { name: 'clk', id: 1, width: 1, kind: 'in' as const },
      { name: 'q', id: 2, width: 8, kind: 'out' as const },
    ],
    mems: [{ name: 'data', id: 3, kind: 'ram' as const, width: 8, addrWidth: 4 }],
  };
  const drive = (assigns: { name: string; value: bigint; defined: bigint }[]): SessionEvent => ({
    kind: 'drive',
    names: assigns.map((a) => a.name),
    assigns,
  });

  test('a drive is one set per pin, with a mask only when the pin is not wholly known', () => {
    expect(commandFor(drive([{ name: 'a', value: 0xan, defined: 0xfn }]), session)).toEqual(['> set a 0xa', 'ok']);
    expect(commandFor(drive([{ name: 'clk', value: 1n, defined: 1n }, { name: 'a', value: 3n, defined: 0xfn }]), session)).toEqual([
      '> set clk 0x1',
      'ok',
      '> set a 0x3',
      'ok',
    ]);
    expect(commandFor(drive([{ name: 'a', value: 0x5n, defined: 0x3n }]), session)).toEqual(['> set a 0x1 0x3', 'ok']);
    expect(commandFor(drive([{ name: 'a', value: 0n, defined: 0n }]), session)).toEqual(['> set a 0x0 0x0', 'ok']);
    // Canonical: a value bit under an unknown mask bit is not written.
    expect(commandFor(drive([{ name: 'a', value: 0xfn, defined: 0xcn }]), session)).toEqual(['> set a 0xc 0xc', 'ok']);
    // A name the session does not know keeps its mask rather than guessing a width.
    expect(commandFor(drive([{ name: 'zz', value: 1n, defined: 1n }]), session)).toEqual(['> set zz 0x1 0x1', 'ok']);
    // Every line is the grammar's, so the echo parses once its mark is stripped.
    for (const line of commandFor(drive([{ name: 'a', value: 0x5n, defined: 0x3n }]), session)) {
      if (line.startsWith('> ')) expect(parseLine(line.slice(2)).ok).toBe(true);
    }
  });

  test('memory events are a poke, a clear or a comment about an image', () => {
    expect(commandFor({ kind: 'memory', name: 'data', op: 'poke', addr: 2n, value: 0x5an, defined: 0xffn }, session)).toEqual(['> poke data 0x2 0x5a', 'ok']);
    expect(commandFor({ kind: 'memory', name: 'data', op: 'poke', addr: 15n, value: 0n, defined: 0n }, session)).toEqual(['> poke data 0xf 0x0 0x0', 'ok']);
    expect(commandFor({ kind: 'memory', name: 'data', op: 'clear' }, session)).toEqual(['> clear data', 'ok']);
    expect(commandFor({ kind: 'memory', name: 'code', op: 'load', words: 4 }, session)).toEqual(['# code: image from the memory panel, 4 words']);
    expect(commandFor({ kind: 'memory', name: 'code', op: 'load', words: 1 }, session)).toEqual(['# code: image from the memory panel, 1 word']);
  });

  test('a rebuild is a reset; an end is nothing', () => {
    expect(commandFor({ kind: 'rebuilt' }, session)).toEqual(['> reset', 'ok']);
    expect(commandFor({ kind: 'destroyed' }, session)).toEqual([]);
  });
});

describe('a pasted script', () => {
  test('one line is ordinary text for the prompt', () => {
    expect(pastedScript('', 'set a 1')).toBeNull();
    expect(pastedScript('set ', 'a 1')).toBeNull();
  });

  test('every whole line runs, and the unfinished one stays in the prompt', () => {
    expect(pastedScript('', 'set a 1\nset b 0\nget out')).toEqual({ lines: ['set a 1', 'set b 0'], rest: 'get out' });
    expect(pastedScript('', 'set a 1\nget out\n')).toEqual({ lines: ['set a 1', 'get out'], rest: '' });
  });

  test('what was typed before the caret joins the first line', () => {
    expect(pastedScript('set a ', '1\nget out\n')).toEqual({ lines: ['set a 1', 'get out'], rest: '' });
  });

  test('blank lines go, comments stay, and every line ending is read', () => {
    expect(pastedScript('', '# load\r\n\r\nset a 1\r   \nget out\n')).toEqual({ lines: ['# load', 'set a 1', 'get out'], rest: '' });
  });

  test('the lines are the ones scriptOf gives back from the log', () => {
    const script = pastedScript('', '# a program\nset a 1\nget out\n')!;
    expect(scriptOf(script.lines.map(promptEcho))).toEqual(['# a program', 'set a 1', 'get out']);
  });
});
