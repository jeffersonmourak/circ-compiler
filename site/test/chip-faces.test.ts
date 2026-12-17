// The Chip faces section and the agent's read and write, driven through the
// same controller the playground mounts, over a real DOM and a canvas stand-in.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { ChipFaces, modulePortsOf, projectFileOf, type ChipFacesDeps, type FaceCanvas, type PortsSource } from '../src/scripts/chip-faces.ts';
import { decodeShareFaces, type ModuleFaces } from '../src/utils/module-faces.ts';
import { sourceImageKey } from '../src/utils/source-images.ts';

const window = new Window();
const previous = (globalThis as { document?: unknown }).document;
beforeAll(() => { (globalThis as { document?: unknown }).document = window.document; });
afterAll(() => { (globalThis as { document?: unknown }).document = previous; });

// digit.circ has `seg[7]` and `dp`; count.circ has an 8-bit output `q`;
// main.circ is the root. File ids are the analysis's.
const ANALYSIS: PortsSource = {
  files: [{ file_id: 0, path: '/playground/main.circ' }, { file_id: 1, path: '/playground/digit.circ' }, { file_id: 2, path: '/playground/count.circ' }, { file_id: 3, path: '<builtin>/xor.circ' }],
  symbols: [
    { file_id: 0, name: 's', kind: 'input', width: 7 },
    { file_id: 1, name: 'seg', kind: 'input', width: 7 }, { file_id: 1, name: 'dp', kind: 'input', width: 1 }, { file_id: 1, name: 'lit', kind: 'led', width: 7 },
    { file_id: 2, name: 'clk', kind: 'input', width: 1 }, { file_id: 2, name: 'q', kind: 'output', width: 8 },
  ],
};

/** The renderer's canvas, reduced to what the controller drives. */
class FakeCanvas implements FaceCanvas {
  layouts = 0;
  hidden = new Set<number>();
  constructor(private readonly options: ReturnType<ChipFaces['canvasOptions']>, private readonly chips: { id: number; file: number }[]) {}
  rebuildLayout() { this.layouts += 1; }
  faces() {
    return this.chips.flatMap((chip) => this.options.faces(chip)
      ? [{ id: chip.id, file: chip.file, state: this.hidden.has(chip.id) ? 'hidden' as const : 'shown' as const, problem: null }]
      : []);
  }
  setFaceShown(id: number, shown: boolean) {
    if (shown) this.hidden.delete(id); else this.hidden.add(id);
    this.layouts += 1;
    return true;
  }
  /** What a double-click on a chip does. */
  doubleClick(id: number) {
    const chip = this.chips.find((c) => c.id === id)!;
    const shown = this.hidden.has(id);
    this.setFaceShown(id, shown);
    this.options.onFaceToggle(chip, shown);
  }
}

function mount(over: Partial<ChipFacesDeps> = {}) {
  const root = window.document.createElement('fieldset') as unknown as HTMLElement;
  const state = { moduleFaces: {} as ModuleFaces, revision: 0, project: 'scratch:a' as string | null, files: ['digit.circ', 'count.circ', 'main.circ'], analysis: ANALYSIS as PortsSource | null };
  const faces = new ChipFaces({
    root,
    projectId: () => state.project,
    files: () => state.files,
    entryFile: () => 'main.circ',
    analysis: () => state.analysis,
    artifactFiles: () => new Map(ANALYSIS.files.map((f) => [f.file_id, f.path])),
    faces: () => state.moduleFaces,
    update: (mutate) => mutate(state),
    nextRevision: () => `page:faces:${++state.revision}`,
    target: () => ({ projectId: 'scratch:a', targetEpoch: 'epoch:1' }),
    ...over,
  });
  faces.refresh();
  const row = (file: string) => root.querySelector(`[data-face-file="${file}"]`) as unknown as HTMLElement | null;
  const field = <T extends HTMLElement>(file: string, selector: string) => row(file)!.querySelector(selector) as unknown as T;
  const change = (el: HTMLElement) => el.dispatchEvent(new window.Event('change', { bubbles: true }) as unknown as Event);
  const pick = (file: string, face: string) => { const el = field<HTMLSelectElement>(file, '[data-face-field="face"]'); el.value = face; change(el); };
  const problem = (file: string) => row(file)?.querySelector('[data-face-problem]')?.textContent ?? null;
  const stored = (file: string) => state.moduleFaces[sourceImageKey(state.project, file)];
  return { faces, root, state, row, field, change, pick, problem, stored };
}

const input = (file: string, face: string | null, extra: Record<string, unknown> = {}) =>
  ({ projectId: 'scratch:a', expectedTargetEpoch: 'epoch:1', expectedFacesRevision: '', file, face, ...extra });

describe('reading a module', () => {
  test('a file is found by its project path, and its pins by kind', () => {
    expect(projectFileOf('/playground/digit.circ')).toBe('digit.circ');
    expect(projectFileOf('<builtin>/xor.circ')).toBeNull();
    expect(projectFileOf(undefined)).toBeNull();
    expect(modulePortsOf(ANALYSIS, 'digit.circ')).toEqual({ inputs: [{ name: 'seg', width: 7 }, { name: 'dp', width: 1 }], outputs: [] });
    expect(modulePortsOf(ANALYSIS, 'count.circ')).toEqual({ inputs: [{ name: 'clk', width: 1 }], outputs: [{ name: 'q', width: 8 }] });
    expect(modulePortsOf(ANALYSIS, 'missing.circ')).toBeNull();
    expect(modulePortsOf(null, 'digit.circ')).toBeNull();
  });
});

describe('the section', () => {
  test('it lists every module file and never the entry file', () => {
    const { root, row } = mount();
    expect(Array.from(root.querySelectorAll('[data-face-file]'), (e) => (e as unknown as HTMLElement).dataset.faceFile)).toEqual(['digit.circ', 'count.circ']);
    expect(row('main.circ')).toBeNull();
    const options = Array.from(row('digit.circ')!.querySelectorAll('[data-face-field="face"] option'), (o) => [(o as unknown as HTMLOptionElement).value, o.textContent]);
    expect(options).toEqual([['', 'No face'], ['seven-segment', 'Seven-segment digit'], ['number', 'Number readout'], ['dot-matrix', 'Dot matrix']]);
  });

  test('a project of one file says where a face goes', () => {
    const { root } = mount({ files: () => ['main.circ'] });
    expect(root.querySelectorAll('[data-face-file]')).toHaveLength(0);
    expect(root.textContent).toContain('A face goes on a module');
  });

  test('picking a face stores it, and offers its ports and options', () => {
    const { pick, stored, row, field } = mount();
    pick('digit.circ', 'seven-segment');
    expect(stored('digit.circ')).toEqual({ face: 'seven-segment' });
    expect(Array.from(row('digit.circ')!.querySelectorAll('[data-face-field="port"]'), (e) => (e as unknown as HTMLElement).dataset.facePort)).toEqual(['seg', 'dp']);
    expect(field<HTMLInputElement>('digit.circ', '[data-face-field="shown"]').checked).toBe(true);
    // The module's own pins are offered for the map.
    expect(Array.from(row('digit.circ')!.querySelectorAll('[data-face-port="seg"] option'), (o) => (o as unknown as HTMLOptionElement).value)).toEqual(['', 'seg', 'dp']);
    pick('digit.circ', '');
    expect(stored('digit.circ')).toBeUndefined();
    expect(row('digit.circ')!.querySelectorAll('[data-face-field="port"]')).toHaveLength(0);
  });

  test('a face that cannot bind shows the reason, and mapping the port clears it', () => {
    const { pick, problem, field, change, stored, faces } = mount();
    pick('count.circ', 'number');
    expect(problem('count.circ')).toBe('Cannot draw: number: needs value[1..64]. Map value to a port.');
    // The same words reach the agent's read.
    expect(faces.status().modules).toEqual([{ file: 'count.circ', face: 'number', ports: {}, options: {}, shown: true, state: 'problem', problem: 'number: needs value[1..64]' }]);

    const port = field<HTMLInputElement>('count.circ', '[data-face-port="value"]');
    port.value = 'q';
    change(port);
    expect(stored('count.circ')).toEqual({ face: 'number', ports: { value: 'q' } });
    expect(problem('count.circ')).toBeNull();
    expect(faces.status().modules[0]).toMatchObject({ state: 'shown', problem: null, ports: { value: 'q' } });

    // The field is a list of the module's own pins, so a port that is not
    // there cannot be chosen; unmapping brings the problem back.
    const again = field<HTMLSelectElement>('count.circ', '[data-face-port="value"]');
    again.value = '';
    change(again);
    expect(problem('count.circ')).toBe('Cannot draw: number: needs value[1..64]. Map value to a port.');
  });

  test('options are set from the section, and a new face starts with none', () => {
    const { pick, field, change, stored } = mount();
    pick('count.circ', 'number');
    const base = field<HTMLSelectElement>('count.circ', '[data-face-option="base"]');
    base.value = 'hex';
    change(base);
    expect(stored('count.circ')).toEqual({ face: 'number', options: { base: 'hex' } });
    pick('count.circ', 'dot-matrix');
    expect(stored('count.circ')).toEqual({ face: 'dot-matrix' });
    const columns = field<HTMLInputElement>('count.circ', '[data-face-option="columns"]');
    columns.value = '4';
    change(columns);
    expect(stored('count.circ')).toEqual({ face: 'dot-matrix', options: { columns: 4 } });
  });

  test('the Show control and a double-click on the chip are one switch', () => {
    const { faces, pick, field, change, stored } = mount();
    pick('digit.circ', 'seven-segment');
    const canvas = new FakeCanvas(faces.canvasOptions(), [{ id: 10, file: 1 }, { id: 11, file: 1 }, { id: 12, file: 2 }]);
    const relaid: boolean[] = [];
    faces.attach(canvas, (fromChip) => { relaid.push(fromChip); });
    expect(canvas.faces().map((f) => [f.id, f.state])).toEqual([[10, 'shown'], [11, 'shown']]);

    // Off from the section: every chip of the module, and the page relinks.
    const shown = field<HTMLInputElement>('digit.circ', '[data-face-field="shown"]');
    shown.checked = false;
    change(shown);
    expect(stored('digit.circ')).toEqual({ face: 'seven-segment', off: true });
    expect(canvas.faces().map((f) => f.state)).toEqual(['hidden', 'hidden']);
    // A change from the section asks the page to fit the circuit again.
    expect(relaid).toEqual([false]);
    expect(faces.status().modules[0]).toMatchObject({ shown: false, state: 'hidden' });

    // On by a double-click on one chip: the module's other chip follows.
    canvas.doubleClick(11);
    // A double-click says so: the page keeps the view the reader is in.
    expect(relaid).toEqual([false, true]);
    expect(stored('digit.circ')).toEqual({ face: 'seven-segment' });
    expect(canvas.faces().map((f) => f.state)).toEqual(['shown', 'shown']);
    expect(field<HTMLInputElement>('digit.circ', '[data-face-field="shown"]').checked).toBe(true);

    // A canvas built while a face is off starts with it hidden.
    canvas.doubleClick(10);
    const rebuilt = new FakeCanvas(faces.canvasOptions(), [{ id: 20, file: 1 }]);
    faces.attach(rebuilt);
    expect(rebuilt.faces().map((f) => f.state)).toEqual(['hidden']);
  });

  test('the canvas is given a face by file, and nothing for a file with none', () => {
    const { faces, pick } = mount();
    pick('digit.circ', 'seven-segment');
    const options = faces.canvasOptions();
    expect(options.faces({ file: 1 })?.face.name).toBe('seven-segment');
    expect(options.faces({ file: 2 })).toBeUndefined();
    expect(options.faces({ file: 3 })).toBeUndefined();
    expect(options.faces({ file: 99 })).toBeUndefined();
  });

  test('the share text is the project\'s faces, and empty with none', () => {
    const { faces, pick, field, change } = mount();
    expect(faces.shareText()).toBe('');
    pick('count.circ', 'number');
    const port = field<HTMLInputElement>('count.circ', '[data-face-port="value"]');
    port.value = 'q';
    change(port);
    expect(faces.shareText()).toBe('count.circ:number,value~q');
    expect(decodeShareFaces(faces.shareText())).toEqual({ 'count.circ': { face: 'number', ports: { value: 'q' } } });
  });
});

describe('the agent', () => {
  test('status lists the faces with their own revision, and what may be attached', () => {
    const { faces } = mount();
    const first = faces.status();
    expect(first).toEqual({ revision: 'page:faces:1', available: ['seven-segment', 'number', 'dot-matrix'], modules: [] });
  });

  test('setModuleFace attaches, replaces and removes, moving the revision each time', () => {
    const { faces, stored, row, field } = mount();
    const rev = () => faces.status().revision;
    const set = faces.setForAgent({ ...input('count.circ', 'number', { ports: { value: 'q' }, options: { base: 'hex' } }), expectedFacesRevision: rev() });
    expect(set).toEqual({ ok: true, value: {
      facesRevision: 'page:faces:2', owner: { projectId: 'scratch:a', file: 'count.circ' },
      module: { file: 'count.circ', face: 'number', ports: { value: 'q' }, options: { base: 'hex' }, shown: true, state: 'shown', problem: null },
    } });
    expect(stored('count.circ')).toEqual({ face: 'number', ports: { value: 'q' }, options: { base: 'hex' } });
    // The section shows what the agent did.
    expect(field<HTMLSelectElement>('count.circ', '[data-face-field="face"]').value).toBe('number');
    expect(field<HTMLInputElement>('count.circ', '[data-face-port="value"]').value).toBe('q');

    const hidden = faces.setForAgent({ ...input('count.circ', 'number', { ports: { value: 'q' }, options: { base: 'hex' }, shown: false }), expectedFacesRevision: rev() });
    expect(hidden.ok && hidden.value.module).toMatchObject({ shown: false, state: 'hidden' });

    const removed = faces.setForAgent({ ...input('count.circ', null), expectedFacesRevision: rev() });
    expect(removed).toEqual({ ok: true, value: { facesRevision: 'page:faces:4', owner: { projectId: 'scratch:a', file: 'count.circ' }, module: null } });
    expect(stored('count.circ')).toBeUndefined();
    expect(row('count.circ')!.querySelectorAll('[data-face-field="port"]')).toHaveLength(0);
  });

  test('a face that cannot bind is attached, and the result says why', () => {
    const { faces, problem } = mount();
    const set = faces.setForAgent({ ...input('count.circ', 'seven-segment'), expectedFacesRevision: faces.status().revision });
    expect(set.ok && set.value.module).toEqual({ file: 'count.circ', face: 'seven-segment', ports: {}, options: {}, shown: true, state: 'problem', problem: 'seven-segment: needs seg[7]' });
    expect(faces.status().modules[0].problem).toBe('seven-segment: needs seg[7]');
    expect(problem('count.circ')).toBe('Cannot draw: seven-segment: needs seg[7]. Map seg to a port.');
  });

  test('a redrawn canvas follows an agent write', () => {
    const { faces } = mount();
    const canvas = new FakeCanvas(faces.canvasOptions(), [{ id: 10, file: 1 }]);
    faces.attach(canvas);
    faces.setForAgent({ ...input('digit.circ', 'seven-segment'), expectedFacesRevision: faces.status().revision });
    expect(canvas.layouts).toBe(1);
    expect(canvas.faces()).toHaveLength(1);
  });

  test('stale preconditions and bad arguments are refused, and change nothing', () => {
    const { faces, state } = mount();
    const rev = faces.status().revision;
    const code = (r: ReturnType<ChipFaces['setForAgent']>) => (r.ok ? 'ok' : r.error.code);
    expect(code(faces.setForAgent({ ...input('digit.circ', 'seven-segment'), expectedFacesRevision: 'page:faces:0' }))).toBe('FACE_CONFLICT');
    expect(code(faces.setForAgent({ ...input('digit.circ', 'seven-segment'), expectedFacesRevision: rev, expectedTargetEpoch: 'epoch:0' }))).toBe('TARGET_CONFLICT');
    expect(code(faces.setForAgent({ ...input('digit.circ', 'seven-segment'), expectedFacesRevision: rev, projectId: 'scratch:b' }))).toBe('TARGET_CONFLICT');
    const bad = (extra: Record<string, unknown>, file = 'digit.circ', face: string | null = 'number') =>
      code(faces.setForAgent({ ...input(file, face, extra), expectedFacesRevision: rev } as never));
    expect(bad({}, 'gone.circ')).toBe('INVALID_ARGUMENT');
    expect(bad({}, 'main.circ')).toBe('INVALID_ARGUMENT');
    expect(bad({}, 'digit.circ', 'oscilloscope')).toBe('INVALID_ARGUMENT');
    expect(bad({ ports: { nope: 'seg' } })).toBe('INVALID_ARGUMENT');
    expect(bad({ ports: { value: 'not a name' } })).toBe('INVALID_ARGUMENT');
    expect(bad({ options: { base: 'octal' } })).toBe('INVALID_ARGUMENT');
    expect(bad({ options: { columns: 4 } })).toBe('INVALID_ARGUMENT');
    expect(bad({ shown: 'yes' })).toBe('INVALID_ARGUMENT');
    expect(bad({ ports: [] })).toBe('INVALID_ARGUMENT');
    expect(state.moduleFaces).toEqual({});
    expect(faces.status().revision).toBe(rev);
    // Removing a face that is not there changes nothing either.
    expect(code(faces.setForAgent({ ...input('digit.circ', null), expectedFacesRevision: rev }))).toBe('FACE_CONFLICT');
    // The default of an option is accepted, and stored as nothing.
    const ok = faces.setForAgent({ ...input('digit.circ', 'number', { options: { base: 'dec' }, ports: { value: 'seg' } }), expectedFacesRevision: rev });
    expect(ok.ok && ok.value.module).toMatchObject({ options: {}, ports: { value: 'seg' }, state: 'shown' });
  });
});
