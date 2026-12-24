// The checkpoint behind the embedded agent's Keep and Revert, at the level of
// the stored envelope. Each test makes one kind of change with the store's own
// functions, the ones the page's agent handlers call, and checks that a revert
// puts the envelope back. The same changes are driven through the real page
// handlers by evals/checks/checkpoint-page.mjs of the circ-services repository.
import { describe, expect, test } from 'bun:test';
import { CheckpointLog, changesBetween, restoreInto, sameState, snapshot, summarize, summaryIsEmpty, type Checkpointed } from '../src/scripts/agent/checkpoint.ts';
import { WORKSPACE_WRITERS, confirmationFor } from '../src/scripts/agent/confirm.ts';
import { MAX_SCRATCH, createScratch, defaultEnvelope, touchScratch, type PlaygroundEnvelope } from '../src/utils/playground-store.ts';
import { copyFaces, dropFaces, moveFace } from '../src/utils/module-faces.ts';
import { planMutations, type FileMutation } from '../src/scripts/playground-mutations.ts';
import { joinFiles, splitFiles } from '../src/utils/split-files.ts';
import { sourceImageKey } from '../src/utils/source-images.ts';
import { Glob } from 'bun';
import { resolve } from 'node:path';
import type { ToolDescriptor } from '../src/scripts/playground-contract.ts';

const TWO = '// half.circ\ninput a\ninput b\noutput s = a xor b\n\n// main.circ\nimport "half.circ" as half\ninput x\ninput y\noutput z = half(x, y).s\n';
const key = sourceImageKey;

/** An envelope with one two-file project open, a face on half.circ and a preload on main.circ. */
function workspace(): { env: PlaygroundEnvelope; id: string } {
  const env = defaultEnvelope();
  const made = createScratch(env.scratch, { name: 'Adder', source: TWO, now: 1000 });
  env.scratch = made.list;
  const id = made.created!.id;
  env.activeId = id;
  env.activeFile = 'main.circ';
  env.moduleFaces[key(id, 'half.circ')] = { face: 'number' } as never;
  env.sourceImages[key(id, 'main.circ')] = { rom: '00ff' };
  return { env, id };
}

/** What the page's update handler does to the store for a planned batch. */
function applyOperations(env: PlaygroundEnvelope, id: string, operations: FileMutation[], now = 2000): void {
  const files = splitFiles(env.scratch.find((p) => p.id === id)!.source).map(({ name, body }) => ({ name, body }));
  const plan = planMutations(files, env.activeFile!, operations);
  if (!plan.ok) throw new Error(plan.error.reason);
  env.scratch = touchScratch(env.scratch, id, joinFiles(plan.value.files), now).list;
  for (const rename of plan.value.renamed) {
    const images = env.sourceImages[key(id, rename.oldName)];
    if (images) { env.sourceImages[key(id, rename.newName)] = images; delete env.sourceImages[key(id, rename.oldName)]; }
    moveFace(env, id, rename.oldName, rename.newName);
  }
  for (const name of plan.value.deleted) delete env.sourceImages[key(id, name)];
  dropFaces(env, id, plan.value.deleted);
  env.activeFile = plan.value.files[plan.value.active]!.name;
}

/** Run one change inside a turn and revert it; the envelope must be what it was. */
function revertRestores(change: (env: PlaygroundEnvelope, id: string) => void): { summary: ReturnType<typeof summarize> } {
  const { env, id } = workspace();
  const original = snapshot(env);
  const log = new CheckpointLog(() => env);
  log.beginTurn();
  log.beforeTool();
  change(env, id);
  log.afterTool();
  expect(log.open).toBe(true);
  expect(log.userChanged).toBe(false);
  const summary = log.summary()!;
  const target = log.revert()!;
  restoreInto(env, target);
  expect(snapshot(env)).toEqual(original);
  expect(log.open).toBe(false);
  return { summary };
}

describe('a revert undoes each kind of change the agent can make', () => {
  test('a file edit', () => {
    const { summary } = revertRestores((env, id) => applyOperations(env, id, [{ kind: 'edit', name: 'half.circ', edits: [{ from: 0, to: 0, text: '// carry later\n' }] }]));
    expect(summary.projectsChanged).toEqual(['Adder']);
  });

  test('a file creation', () => {
    revertRestores((env, id) => applyOperations(env, id, [{ kind: 'create', name: 'full.circ', body: 'input a\noutput b = a\n' }]));
  });

  test('a file rename, with the face and preload that move with it', () => {
    const { summary } = revertRestores((env, id) => {
      applyOperations(env, id, [{ kind: 'rename', name: 'half.circ', newName: 'ha.circ' }, { kind: 'rename', name: 'main.circ', newName: 'top.circ' }]);
      expect(env.moduleFaces[key(id, 'ha.circ')]).toBeDefined();
      expect(env.moduleFaces[key(id, 'half.circ')]).toBeUndefined();
      expect(env.sourceImages[key(id, 'top.circ')]).toEqual({ rom: '00ff' });
      expect(env.activeFile).toBe('top.circ');
    });
    expect(summary).toMatchObject({ projectsChanged: ['Adder'], entryChanged: true, preloadsChanged: true, facesChanged: true });
  });

  test('a file deletion, with the face it took along', () => {
    const { summary } = revertRestores((env, id) => {
      applyOperations(env, id, [{ kind: 'edit', name: 'main.circ', edits: [{ from: 0, to: TWO.length - TWO.indexOf('import'), text: 'input x\noutput z = x\n' }] }, { kind: 'delete', name: 'half.circ' }]);
      expect(env.moduleFaces[key(id, 'half.circ')]).toBeUndefined();
    });
    expect(summary.facesChanged).toBe(true);
  });

  test('a chip face set, replaced and removed', () => {
    revertRestores((env, id) => { env.moduleFaces[key(id, 'main.circ')] = { face: 'seven-segment' } as never; });
    revertRestores((env, id) => { env.moduleFaces[key(id, 'half.circ')] = { face: 'led' } as never; });
    const { summary } = revertRestores((env, id) => { delete env.moduleFaces[key(id, 'half.circ')]; });
    expect(summary).toMatchObject({ facesChanged: true, preloadsChanged: false, projectsChanged: [] });
  });

  test('a memory preload set, replaced and removed', () => {
    revertRestores((env, id) => { env.sourceImages[key(id, 'half.circ')] = { table: 'aa' }; });
    revertRestores((env, id) => { env.sourceImages[key(id, 'main.circ')] = { rom: '1234' }; });
    const { summary } = revertRestores((env, id) => { delete env.sourceImages[key(id, 'main.circ')]; });
    expect(summary).toMatchObject({ preloadsChanged: true, facesChanged: false, projectsChanged: [] });
  });

  test('a new project, the switch to it, and a project evicted to make room', () => {
    const { env } = workspace();
    for (let i = 0; i < MAX_SCRATCH - 1; i += 1) env.scratch = createScratch(env.scratch, { name: `P${i}`, source: 'input a\noutput b = a\n', now: 1100 + i, keep: env.activeId }).list;
    expect(env.scratch.length).toBe(MAX_SCRATCH);
    const original = snapshot(env);
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    const made = createScratch(env.scratch, { name: 'By the agent', source: 'input q\noutput r = q\n', now: 3000, keep: env.activeId });
    expect(made.evicted.length).toBe(1);
    env.scratch = made.list; env.activeId = made.created!.id; env.activeFile = 'main.circ';
    log.afterTool();
    expect(log.summary()).toMatchObject({ projectsAdded: ['By the agent'], projectsRemoved: ['P0'], projectSwitched: true });
    restoreInto(env, log.revert()!);
    expect(snapshot(env)).toEqual(original);
  });

  test('the scratch copy made when an example is edited', () => {
    const { env, id } = workspace();
    env.activeId = 'example:half-adder'; env.activeFile = 'main.circ';
    const original = snapshot(env);
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    const fork = createScratch(env.scratch, { name: 'Half adder', source: TWO, now: 3000, keep: env.activeId });
    env.scratch = fork.list; env.activeId = fork.created!.id;
    copyFaces(env, id, fork.created!.id, ['half.circ']);
    log.afterTool();
    expect(log.summary()).toMatchObject({ projectsAdded: ['Half adder'], projectSwitched: true, facesChanged: true });
    restoreInto(env, log.revert()!);
    expect(snapshot(env)).toEqual(original);
    expect(env.activeId).toBe('example:half-adder');
  });

  test('settings, layout and open panels are the reader\'s and are not touched', () => {
    const { env, id } = workspace();
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    applyOperations(env, id, [{ kind: 'create', name: 'x.circ' }]);
    log.afterTool();
    env.view = 'truth'; env.side = 'settings'; env.dataOpen = !env.dataOpen;
    const kept = { view: env.view, side: env.side, dataOpen: env.dataOpen, settings: structuredClone(env.settings), layout: structuredClone(env.layout) };
    expect(log.userChanged).toBe(false);
    restoreInto(env, log.revert()!);
    expect({ view: env.view, side: env.side, dataOpen: env.dataOpen, settings: env.settings, layout: env.layout }).toEqual(kept);
  });
});

describe('the life of a checkpoint', () => {
  test('nothing changed is nothing to keep or revert', () => {
    const { env, id } = workspace();
    const log = new CheckpointLog(() => env);
    expect(log.open).toBe(false);
    log.beginTurn();
    expect(log.open).toBe(false);
    expect(summaryIsEmpty(log.summary()!)).toBe(true);
    // A write that changes no content (the clock moved, nothing else).
    env.scratch = touchScratch(env.scratch, id, TWO, 9999).list;
    log.afterTool();
    expect(log.open).toBe(false);
  });

  test('it stays open across messages: a revert returns to the last kept state', () => {
    const { env, id } = workspace();
    const original = snapshot(env);
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    applyOperations(env, id, [{ kind: 'create', name: 'one.circ' }]); log.afterTool();
    log.beginTurn();
    applyOperations(env, id, [{ kind: 'create', name: 'two.circ' }]); log.afterTool();
    expect(log.userChanged).toBe(false);
    restoreInto(env, log.revert()!);
    expect(snapshot(env)).toEqual(original);
  });

  test('keep closes it, and the next message opens a new one from there', () => {
    const { env, id } = workspace();
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    applyOperations(env, id, [{ kind: 'create', name: 'one.circ' }]); log.afterTool();
    log.keep();
    expect(log.open).toBe(false);
    expect(log.revert()).toBeNull();
    const kept = snapshot(env);
    log.beginTurn();
    applyOperations(env, id, [{ kind: 'create', name: 'two.circ' }]); log.afterTool();
    restoreInto(env, log.revert()!);
    expect(snapshot(env)).toEqual(kept);
    expect(splitFiles(env.scratch[0].source).map((f) => f.name)).toContain('one.circ');
  });

  test('restoring does not alias the checkpoint: a later edit cannot reach back into it', () => {
    const { env } = workspace();
    const cp = snapshot(env);
    const frozen = structuredClone(cp);
    restoreInto(env, cp);
    env.scratch[0].source = 'changed'; env.sourceImages['x/y.circ'] = { a: 'b' };
    expect(cp).toEqual(frozen);
  });
});

describe('the reader\'s own edits', () => {
  const userEdit = (env: PlaygroundEnvelope, id: string, text: string, now: number) => applyOperations(env, id, [{ kind: 'edit', name: 'main.circ', edits: [{ from: 0, to: 0, text }] }], now);

  test('asking in the middle of a tool call does not pin the tool\'s edit on the reader', () => {
    const { env, id } = workspace();
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    log.beforeTool();
    applyOperations(env, id, [{ kind: 'create', name: 'one.circ' }]);
    // The panel redraws on every loop event, and reads this each time.
    expect(log.userChanged).toBe(false);
    log.afterTool();
    expect(log.userChanged).toBe(false);
    userEdit(env, id, '// mine\n', 2500);
    expect(log.userChanged).toBe(true);
  });

  test('an edit made while a turn is running is noticed, and survives the agent\'s next tool call', () => {
    const { env, id } = workspace();
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    log.beforeTool(); applyOperations(env, id, [{ kind: 'create', name: 'one.circ' }]); log.afterTool();
    expect(log.userChanged).toBe(false);
    userEdit(env, id, '// mine\n', 2500);
    // The agent's next call lands on top of the reader's edit.
    log.beforeTool(); applyOperations(env, id, [{ kind: 'create', name: 'two.circ' }], 2600); log.afterTool();
    expect(log.userChanged).toBe(true);
    // Still true after further agent work and across messages, until resolved.
    log.beginTurn();
    log.beforeTool(); applyOperations(env, id, [{ kind: 'create', name: 'three.circ' }], 2700); log.afterTool();
    expect(log.userChanged).toBe(true);
  });

  test('an edit made after the turn ended is noticed', () => {
    const { env, id } = workspace();
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    log.beforeTool(); applyOperations(env, id, [{ kind: 'create', name: 'one.circ' }]); log.afterTool();
    expect(log.userChanged).toBe(false);
    userEdit(env, id, '// mine\n', 2500);
    expect(log.userChanged).toBe(true);
  });

  test('a face or a preload the reader changed counts too', () => {
    for (const change of [(env: PlaygroundEnvelope, id: string) => { env.moduleFaces[key(id, 'main.circ')] = { face: 'led' } as never; }, (env: PlaygroundEnvelope, id: string) => { env.sourceImages[key(id, 'main.circ')] = { rom: 'beef' }; }]) {
      const { env, id } = workspace();
      const log = new CheckpointLog(() => env);
      log.beginTurn();
      log.beforeTool(); applyOperations(env, id, [{ kind: 'create', name: 'one.circ' }]); log.afterTool();
      change(env, id);
      expect(log.userChanged).toBe(true);
    }
  });

  test('a revert after the warning discards the reader\'s edit with the agent\'s; keeping keeps both', () => {
    const { env, id } = workspace();
    const original = snapshot(env);
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    log.beforeTool(); applyOperations(env, id, [{ kind: 'create', name: 'one.circ' }]); log.afterTool();
    userEdit(env, id, '// mine\n', 2500);
    expect(log.userChanged).toBe(true);
    const both = snapshot(env);
    restoreInto(env, log.revert()!);
    expect(snapshot(env)).toEqual(original);

    restoreInto(env, both);
    const again = new CheckpointLog(() => env);
    again.beginTurn();
    again.keep();
    expect(sameState(env, both)).toBe(true);
    expect(again.userChanged).toBe(false);
  });

  test('the flag clears once the checkpoint is kept or reverted', () => {
    const { env, id } = workspace();
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    log.beforeTool(); applyOperations(env, id, [{ kind: 'create', name: 'one.circ' }]); log.afterTool();
    userEdit(env, id, '// mine\n', 2500);
    expect(log.userChanged).toBe(true);
    log.keep();
    expect(log.userChanged).toBe(false);
    log.beginTurn();
    expect(log.userChanged).toBe(false);
  });
});

describe('what the agent must ask first', () => {
  test('deleting a file asks, and names every file the batch deletes', () => {
    expect(confirmationFor('circ_update_project', { operations: [{ kind: 'edit', name: 'main.circ', edits: [] }, { kind: 'delete', name: 'half.circ' }, { kind: 'delete', name: 'old.circ' }] }))
      .toEqual({ kind: 'delete_files', files: ['half.circ', 'old.circ'] });
  });

  test('an edit, a creation and a rename do not ask', () => {
    expect(confirmationFor('circ_update_project', { operations: [{ kind: 'edit', name: 'main.circ', edits: [] }, { kind: 'create', name: 'x.circ' }, { kind: 'rename', name: 'a.circ', newName: 'b.circ' }] })).toBeNull();
    for (const tool of ['circ_select_entry', 'circ_set_module_face', 'circ_set_memory_preload', 'circ_compile', 'circ_get_status']) expect(confirmationFor(tool, {})).toBeNull();
  });

  test('creating a project asks', () => {
    expect(confirmationFor('circ_create_project', { name: 'Counter', files: [{ name: 'main.circ', body: '' }] })).toEqual({ kind: 'create_project', name: 'Counter', files: ['main.circ'] });
    expect(confirmationFor('circ_create_project', {})).toEqual({ kind: 'create_project', name: 'Untitled', files: [] });
  });

  test('a malformed call is not waved through as harmless by accident', () => {
    expect(confirmationFor('circ_update_project', { operations: 'delete everything' })).toBeNull();
    expect(confirmationFor('circ_update_project', null)).toBeNull();
    // The registry's schema refuses both before they run (agent-tool-schemas.test.ts).
  });

  // Every tool that is not read-only is accounted for: either the checkpoint
  // covers what it writes, or it is listed here with the reason it need not.
  const NOT_STORED_PROJECT_STATE: Record<string, string> = {
    circ_set_compile_settings: 'a reader setting, not project content',
    circ_set_workbench_settings: 'a reader setting, not project content',
    circ_set_view: 'which panel is showing',
    circ_highlight: 'a transient highlight',
    circ_compile: 'derived from the source',
    circ_request_schematic: 'derived from the source',
    circ_request_truth_table: 'derived from the source',
    circ_prepare_simulation: 'the live session, rebuilt from the source',
    circ_drive: 'the live session',
    circ_reset: 'the live session',
    circ_update_memory: 'the live session; a stored preload goes through circ_set_memory_preload',
    circ_run_verification: 'disposable sessions',
    circ_download_artifact: 'a download',
    circ_download_memory: 'a download',
  };

  test('every tool that writes is covered by the checkpoint or listed as not needing it', async () => {
    const dir = resolve(import.meta.dir, '../src/scripts/agent-tools');
    const writers: string[] = [];
    for await (const file of new Glob('*.ts').scan(dir)) {
      const module = await import(resolve(dir, file)) as Record<string, unknown>;
      for (const [name, value] of Object.entries(module)) {
        if (name.endsWith('Descriptor') && value && typeof value === 'object' && !(value as ToolDescriptor).readOnly) writers.push((value as ToolDescriptor).name);
      }
    }
    const accounted = new Set<string>([...WORKSPACE_WRITERS, ...Object.keys(NOT_STORED_PROJECT_STATE)]);
    expect(writers.filter((name) => !accounted.has(name)).sort()).toEqual([]);
    expect([...accounted].filter((name) => !writers.includes(name)).sort()).toEqual([]);
  });

  test('no tool deletes a project', async () => {
    const dir = resolve(import.meta.dir, '../src/scripts/agent-tools');
    for await (const file of new Glob('*.ts').scan(dir)) {
      const module = await import(resolve(dir, file)) as Record<string, unknown>;
      for (const [name, value] of Object.entries(module)) {
        if (name.endsWith('Descriptor') && value && typeof value === 'object') expect((value as ToolDescriptor).name).not.toMatch(/delete_project|remove_project/);
      }
    }
  });
});

describe('a checkpoint belongs to its project', () => {
  const OTHER = 'input p\noutput q = p\n';
  /** The workspace of the other tests, with a second project that is not open. */
  function two(): { env: PlaygroundEnvelope; a: string; b: string } {
    const { env, id } = workspace();
    const made = createScratch(env.scratch, { name: 'Other', source: OTHER, now: 1001, keep: id });
    env.scratch = made.list;
    const b = made.created!.id;
    env.sourceImages[key(b, 'main.circ')] = { rom: 'aa' };
    return { env, a: id, b };
  }
  const edit = (env: PlaygroundEnvelope, id: string, text: string, now = 2000) => { env.scratch = touchScratch(env.scratch, id, `${text}${env.scratch.find((p) => p.id === id)!.source}`, now).list; };
  const project = (env: PlaygroundEnvelope, id: string) => env.scratch.find((p) => p.id === id);
  const byAgent = (log: CheckpointLog, change: () => void) => { log.beforeTool(); change(); log.afterTool(); };

  test('a revert never touches another project\'s files', () => {
    const { env, a, b } = two();
    const original = snapshot(env);
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    byAgent(log, () => edit(env, a, '// agent\n'));
    expect(log.projects).toEqual([a]);
    restoreInto(env, log.revert()!);
    expect(snapshot(env)).toEqual(original);
  });

  test('the reader\'s edit to a second project survives a revert, and is not warned about', () => {
    const { env, a, b } = two();
    const sourceA = project(env, a)!.source;
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    byAgent(log, () => edit(env, a, '// agent 1\n'));
    // Between two tool calls, and again after the turn, the reader works on the other project.
    edit(env, b, '// reader, mid-turn\n', 2100);
    byAgent(log, () => edit(env, a, '// agent 2\n', 2200));
    edit(env, b, '// reader, after\n', 2300);
    env.sourceImages[key(b, 'main.circ')] = { rom: 'bb' };
    const readerB = structuredClone(project(env, b));
    expect(log.userChanged).toBe(false);
    expect(log.summary()!.projectsChanged).toEqual(['Adder']);
    restoreInto(env, log.revert()!);
    expect(project(env, a)!.source).toBe(sourceA);
    expect(project(env, b)).toEqual(readerB!);
    expect(env.sourceImages[key(b, 'main.circ')]).toEqual({ rom: 'bb' });
  });

  test('opening another project is not an edit: the checkpoint waits, and a revert from there leaves the reader where they are', () => {
    const { env, a, b } = two();
    const sourceA = project(env, a)!.source;
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    byAgent(log, () => edit(env, a, '// agent\n'));
    env.activeId = b; env.activeFile = 'main.circ';
    expect(log.open).toBe(true);
    expect(log.userChanged).toBe(false);
    expect(log.summary()).toMatchObject({ projectsChanged: ['Adder'], projectSwitched: false, entryChanged: false });
    restoreInto(env, log.revert()!);
    expect(project(env, a)!.source).toBe(sourceA);
    expect(env.activeId).toBe(b);
    expect(project(env, b)!.source).toBe(OTHER);
  });

  test('a project the agent created is removed by a revert, with the reader\'s work elsewhere left alone', () => {
    const { env, a, b } = two();
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    let made = '';
    byAgent(log, () => { const created = createScratch(env.scratch, { name: 'Counter', source: 'input clk\noutput q = clk\n', now: 3000, keep: env.activeId }); env.scratch = created.list; made = created.created!.id; env.activeId = made; env.activeFile = 'main.circ'; env.moduleFaces[key(made, 'main.circ')] = { face: 'number' } as never; });
    expect(log.summary()).toMatchObject({ projectsAdded: ['Counter'], projectSwitched: true });
    // The reader edits the other project, and makes one of their own.
    edit(env, b, '// reader\n', 3100);
    const own = createScratch(env.scratch, { name: 'Mine', source: OTHER, now: 3200, keep: env.activeId });
    env.scratch = own.list;
    const readerB = structuredClone(project(env, b));
    expect(log.userChanged).toBe(false);
    restoreInto(env, log.revert()!);
    expect(project(env, made)).toBeUndefined();
    expect(env.moduleFaces[key(made, 'main.circ')]).toBeUndefined();
    expect(env.activeId).toBe(a);
    expect(env.activeFile).toBe('main.circ');
    expect(project(env, b)).toEqual(readerB!);
    expect(project(env, own.created!.id)!.name).toBe('Mine');
  });

  test('a second project the agent edits goes back to how the reader left it, not to how it was when the chat began', () => {
    const { env, a, b } = two();
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    byAgent(log, () => edit(env, a, '// agent\n'));
    edit(env, b, '// reader first\n', 2100);
    const readerB = project(env, b)!.source;
    byAgent(log, () => edit(env, b, '// agent too\n', 2200));
    expect(new Set(log.projects)).toEqual(new Set([a, b]));
    restoreInto(env, log.revert()!);
    expect(project(env, b)!.source).toBe(readerB);
  });

  test('the reader\'s edit to the checkpoint\'s own project is still warned about', () => {
    const { env, a } = two();
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    byAgent(log, () => edit(env, a, '// agent\n'));
    edit(env, a, '// reader\n', 2100);
    expect(log.userChanged).toBe(true);
  });

  test('a stored checkpoint opens again after a reload and reverts the same way', () => {
    const { env, a, b } = two();
    const original = snapshot(env);
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    let made = '';
    byAgent(log, () => edit(env, a, '// agent\n'));
    byAgent(log, () => { const created = createScratch(env.scratch, { name: 'Counter', source: 'input clk\noutput q = clk\n', now: 3000, keep: env.activeId }); env.scratch = created.list; made = created.created!.id; env.activeId = made; env.activeFile = 'main.circ'; });
    const stored = JSON.parse(JSON.stringify(log.store()));
    // It holds its own projects and nothing of the reader's others.
    expect(JSON.stringify(stored)).not.toContain('output q = p');
    expect(stored.owned.sort()).toEqual([a, made].sort());
    const again = new CheckpointLog(() => env);
    expect(again.open).toBe(false);
    again.load(stored);
    expect(again.open).toBe(true);
    expect(again.summary()).toEqual(log.summary());
    expect(again.userChanged).toBe(false);
    restoreInto(env, again.revert()!);
    expect(snapshot(env)).toEqual(original);
    expect(again.store()).toBeNull();
  });

  test('a reader\'s edit made while the page was closed is noticed when the stored checkpoint opens', () => {
    const { env, a } = two();
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    byAgent(log, () => edit(env, a, '// agent\n'));
    const stored = log.store()!;
    edit(env, a, '// reader, in another session\n', 5000);
    const again = new CheckpointLog(() => env);
    again.load(stored);
    expect(again.userChanged).toBe(true);
  });
  test('an earlier chat\'s open checkpoint is taken in when the agent comes to its project, so both changes are undone', () => {
    const { env, a, b } = two();
    const original = snapshot(env);
    // An earlier chat, in the second project, left a change neither kept nor reverted.
    env.activeId = b;
    const earlier = new CheckpointLog(() => env);
    earlier.beginTurn();
    byAgent(earlier, () => edit(env, b, '// earlier chat\n'));
    const stored = earlier.store()!;
    env.activeId = a;
    // This chat starts in the first project, opens the second, and changes it again.
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    byAgent(log, () => edit(env, a, '// this chat\n', 3000));
    byAgent(log, () => { env.activeId = b; });
    log.absorb(stored);
    byAgent(log, () => edit(env, b, '// this chat too\n', 4000));
    expect(log.projects.sort()).toEqual([a, b].sort());
    expect(log.userChanged).toBe(false);
    restoreInto(env, log.revert()!);
    expect(project(env, a)!.source).toBe(original.scratch.find((p) => p.id === a)!.source);
    expect(project(env, b)!.source).toBe(OTHER);
    expect(env.activeId).toBe(a);
  });

  test('taken in after this chat already changed that project, the earlier state still wins', () => {
    const { env, a, b } = two();
    env.activeId = b;
    const earlier = new CheckpointLog(() => env);
    earlier.beginTurn();
    byAgent(earlier, () => edit(env, b, '// earlier chat\n'));
    const stored = earlier.store()!;
    env.activeId = a;
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    byAgent(log, () => { env.activeId = b; edit(env, b, '// this chat\n', 3000); });
    log.absorb(stored);
    restoreInto(env, log.revert()!);
    expect(project(env, b)!.source).toBe(OTHER);
  });

  test('with no checkpoint open, taking one in opens it as it was', () => {
    const { env, b } = two();
    env.activeId = b;
    const earlier = new CheckpointLog(() => env);
    earlier.beginTurn();
    byAgent(earlier, () => edit(env, b, '// earlier chat\n'));
    const log = new CheckpointLog(() => env);
    log.absorb(earlier.store()!);
    expect(log.open).toBe(true);
    restoreInto(env, log.revert()!);
    expect(project(env, b)!.source).toBe(OTHER);
  });
  test('a message the agent changed nothing for leaves no checkpoint, so the reader\'s next edit is their own', () => {
    const { env, a } = two();
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    byAgent(log, () => undefined);
    log.endTurn();
    edit(env, a, '// the reader, afterwards\n');
    expect(log.open).toBe(false);
    expect(log.summary()).toBeNull();
    expect(log.revert()).toBeNull();
  });

  test('a message the agent did change something for keeps its checkpoint past the end of the turn', () => {
    const { env, a } = two();
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    byAgent(log, () => edit(env, a, '// agent\n'));
    log.endTurn();
    expect(log.open).toBe(true);
    // And so does one that was open before a message that changed nothing.
    log.beginTurn();
    log.endTurn();
    expect(log.open).toBe(true);
  });
});

describe('what the Keep and Revert card lists', () => {
  const EMPTY_LIST = { files: [], faces: [], preloads: [] };
  /** A checkpoint with one message begun, and a way to make a change as the agent or as the reader. */
  const begun = () => {
    const { env, id } = workspace();
    const log = new CheckpointLog(() => env);
    log.beginTurn();
    let now = 2000;
    /** As the loop does it: a tool call that renames says so. */
    const agent = (change: () => FileMutation[] | void) => { log.beforeTool(); const did = change() ?? []; log.afterTool(did.flatMap((op) => (op.kind === 'rename' ? [{ from: op.name, to: op.newName }] : []))); };
    const ops = (operations: FileMutation[]) => { applyOperations(env, id, operations, (now += 100)); return operations; };
    const at = { project: 'Adder', projectId: id };
    return { env, id, log, agent, ops, at };
  };
  const insert = (name: string, text: string): FileMutation => ({ kind: 'edit', name, edits: [{ from: 0, to: 0, text }] });

  test('nothing open is nothing to list', () => {
    const { env } = workspace();
    const log = new CheckpointLog(() => env);
    expect(log.details()).toBeNull();
    log.beginTurn();
    expect(log.details()).toEqual({ ...EMPTY_LIST, reader: EMPTY_LIST });
  });

  test('a changed file, with the lines it gained and lost', () => {
    const { log, agent, ops, at } = begun();
    agent(() => ops([{ kind: 'edit', name: 'half.circ', edits: [{ from: 0, to: 'input a\n'.length, text: 'input first\n// one more line\n' }] }]));
    expect(log.details()).toEqual({ files: [{ ...at, path: 'half.circ', status: 'changed', added: 2, removed: 1 }], faces: [], preloads: [], reader: EMPTY_LIST });
  });

  test('a new file and a deleted file', () => {
    const { log, agent, ops, at } = begun();
    agent(() => ops([{ kind: 'create', name: 'carry.circ' }, insert('carry.circ', 'input a\ninput b\noutput c = a and b\n')]));
    agent(() => ops([{ kind: 'edit', name: 'main.circ', edits: [{ from: 0, to: 'import "half.circ" as half\n'.length, text: '' }] }, { kind: 'delete', name: 'half.circ' }]));
    const details = log.details()!;
    expect(details.files).toEqual([
      // A file is made with one line in it.
      { ...at, path: 'carry.circ', status: 'new', added: 4, removed: 0 },
      { ...at, path: 'main.circ', status: 'changed', added: 0, removed: 1 },
      { ...at, path: 'half.circ', status: 'deleted', added: 0, removed: 3 },
    ]);
    // The face went with its file: the deletion says it.
    expect(details.faces).toEqual([]);
  });

  test('a renamed file names the path it had, and its face and preload moved with it and did not change', () => {
    const { log, agent, ops, at } = begun();
    agent(() => ops([{ kind: 'rename', name: 'half.circ', newName: 'ha.circ' }, { kind: 'rename', name: 'main.circ', newName: 'top.circ' }]));
    expect(log.details()).toEqual({
      files: [{ ...at, path: 'ha.circ', status: 'renamed', from: 'half.circ', added: 0, removed: 0 }, { ...at, path: 'top.circ', status: 'renamed', from: 'main.circ', added: 0, removed: 0 }],
      faces: [], preloads: [], reader: EMPTY_LIST,
    });
  });

  test('a file renamed and then edited is still one file renamed, with the edit counted', () => {
    const { log, agent, ops, at } = begun();
    agent(() => ops([{ kind: 'rename', name: 'half.circ', newName: 'ha.circ' }]));
    agent(() => ops([insert('ha.circ', '// the half adder\n')]));
    expect(log.details()!.files).toEqual([{ ...at, path: 'ha.circ', status: 'renamed', from: 'half.circ', added: 1, removed: 0 }]);
  });

  test('a file replaced by an unlike one under another name is a deletion and a new file', () => {
    const { log, agent, ops, at } = begun();
    agent(() => ops([{ kind: 'edit', name: 'main.circ', edits: [{ from: 0, to: 'import "half.circ" as half\n'.length, text: '' }] }, { kind: 'delete', name: 'half.circ' }, { kind: 'create', name: 'mux.circ' }, insert('mux.circ', 'input s\ninput p\ninput q\noutput o = (s and p) or (not s and q)\n')]));
    expect(log.details()!.files.map((file) => [file.path, file.status])).toEqual([['mux.circ', 'new'], ['main.circ', 'changed'], ['half.circ', 'deleted']]);
  });

  test('the chips whose face changed and the memories whose preload changed, by name', () => {
    const { env, id, log, agent, at } = begun();
    agent(() => { env.moduleFaces[key(id, 'main.circ')] = { face: 'seven-segment' } as never; });
    agent(() => { delete env.moduleFaces[key(id, 'half.circ')]; });
    agent(() => { env.sourceImages[key(id, 'main.circ')] = { rom: '1234', table: 'aa' }; });
    agent(() => { env.sourceImages[key(id, 'half.circ')] = { lut: '01' }; });
    const details = log.details()!;
    expect(details.files).toEqual([]);
    expect(details.faces).toEqual([{ ...at, file: 'half.circ', name: 'half' }, { ...at, file: 'main.circ', name: 'main' }]);
    expect(details.preloads).toEqual([{ ...at, file: 'half.circ', name: 'lut' }, { ...at, file: 'main.circ', name: 'rom' }, { ...at, file: 'main.circ', name: 'table' }]);
    // A preload put back as it was is not listed.
    agent(() => { env.sourceImages[key(id, 'main.circ')] = { rom: '00ff', table: 'aa' }; });
    expect(log.details()!.preloads.map((one) => one.name)).toEqual(['lut', 'table']);
  });

  test('a face set on a renamed file is listed under the name the file has now', () => {
    const { env, id, log, agent, ops, at } = begun();
    agent(() => ops([{ kind: 'rename', name: 'half.circ', newName: 'ha.circ' }]));
    agent(() => { env.moduleFaces[key(id, 'ha.circ')] = { face: 'led' } as never; });
    expect(log.details()!.faces).toEqual([{ ...at, file: 'ha.circ', name: 'ha' }]);
  });

  test('the reader\'s own edits after the agent stopped are listed apart, and the agent\'s list does not move', () => {
    const { env, id, log, agent, ops, at } = begun();
    agent(() => ops([insert('half.circ', '// agent\n')]));
    const mine = log.details()!.files;
    ops([insert('main.circ', '// reader\n// reader again\n')]);
    ops([{ kind: 'create', name: 'notes.circ' }]);
    env.moduleFaces[key(id, 'main.circ')] = { face: 'led' } as never;
    env.sourceImages[key(id, 'main.circ')] = { rom: 'beef' };
    const details = log.details()!;
    expect(details.files).toEqual(mine);
    expect(details.files).toEqual([{ ...at, path: 'half.circ', status: 'changed', added: 1, removed: 0 }]);
    expect(details.reader).toEqual({
      files: [{ ...at, path: 'notes.circ', status: 'new', added: 1, removed: 0 }, { ...at, path: 'main.circ', status: 'changed', added: 2, removed: 0 }],
      faces: [{ ...at, file: 'main.circ', name: 'main' }],
      preloads: [{ ...at, file: 'main.circ', name: 'rom' }],
    });
    expect(log.userChanged).toBe(true);
    // Asking again, as the panel does on every redraw, counts nothing twice.
    expect(log.details()).toEqual(details);
  });

  test('typing in one line many times is one line changed, not one for each keystroke', () => {
    const { log, agent, ops, at } = begun();
    agent(() => ops([insert('half.circ', '// agent\n')]));
    for (const text of ['/', '/', ' ', 'm', 'e']) { ops([{ kind: 'edit', name: 'main.circ', edits: [{ from: 0, to: 0, text }] }]); expect(log.userChanged).toBe(true); }
    expect(log.details()!.reader.files).toEqual([{ ...at, path: 'main.circ', status: 'changed', added: 1, removed: 1 }]);
  });

  test('an edit the reader made while the agent was working stays the reader\'s after the agent\'s next call', () => {
    const { log, agent, ops, at } = begun();
    agent(() => ops([{ kind: 'create', name: 'one.circ' }, insert('one.circ', 'input a\noutput b = a\n')]));
    ops([insert('main.circ', '// reader\n')]);
    ops([{ kind: 'create', name: 'mine.circ' }]);
    agent(() => ops([insert('half.circ', '// agent\n')]));
    const details = log.details()!;
    expect(details.files).toEqual([{ ...at, path: 'half.circ', status: 'changed', added: 1, removed: 0 }, { ...at, path: 'one.circ', status: 'new', added: 3, removed: 0 }]);
    expect(details.reader.files).toEqual([{ ...at, path: 'mine.circ', status: 'new', added: 1, removed: 0 }, { ...at, path: 'main.circ', status: 'changed', added: 1, removed: 0 }]);
  });

  test('a file the agent changes after the reader did is the agent\'s from there on', () => {
    const { log, agent, ops, at } = begun();
    agent(() => ops([insert('half.circ', '// agent\n')]));
    ops([insert('main.circ', '// reader\n')]);
    agent(() => ops([insert('main.circ', '// agent, on top\n')]));
    const details = log.details()!;
    expect(details.files).toEqual([{ ...at, path: 'half.circ', status: 'changed', added: 1, removed: 0 }, { ...at, path: 'main.circ', status: 'changed', added: 2, removed: 0 }]);
    expect(details.reader).toEqual(EMPTY_LIST);
    // The warning before a revert still stands: the reader did edit.
    expect(log.userChanged).toBe(true);
  });

  test('a file the reader deleted, and one the agent deleted, are each listed where they belong', () => {
    const { log, agent, ops } = begun();
    agent(() => ops([{ kind: 'create', name: 'one.circ' }, { kind: 'create', name: 'two.circ' }]));
    ops([{ kind: 'delete', name: 'one.circ' }]);
    agent(() => ops([{ kind: 'delete', name: 'two.circ' }, insert('main.circ', '// agent\n')]));
    const details = log.details()!;
    expect(details.files.map((file) => [file.path, file.status])).toEqual([['one.circ', 'new'], ['main.circ', 'changed']]);
    expect(details.reader.files.map((file) => [file.path, file.status])).toEqual([['one.circ', 'deleted']]);
  });

  test('the lists survive a reload, and a checkpoint stored before they were kept reads as the agent\'s alone', () => {
    const { env, log, agent, ops } = begun();
    agent(() => ops([insert('half.circ', '// agent\n')]));
    // With no edit of the reader's, nothing more is stored than before.
    expect(log.store()!.agentOnly).toBeUndefined();
    ops([insert('main.circ', '// reader\n')]);
    agent(() => ops([{ kind: 'create', name: 'one.circ' }]));
    const details = log.details()!;
    const stored = JSON.parse(JSON.stringify(log.store()));
    expect(stored.agentOnly).toBeDefined();
    const again = new CheckpointLog(() => env);
    again.load(stored);
    expect(again.details()).toEqual(details);
    const { agentOnly: _dropped, ...older } = stored;
    const old = new CheckpointLog(() => env);
    old.load(older);
    expect(old.details()!.reader).toEqual(EMPTY_LIST);
    expect(old.details()!.files.map((file) => file.path)).toEqual(['half.circ', 'one.circ', 'main.circ']);
    expect(old.userChanged).toBe(true);
  });

  test('a project the agent made lists its files as new, under its own name, and its starting faces are not changes', () => {
    const { env, id, log, agent, at } = begun();
    let made = '';
    agent(() => {
      const created = createScratch(env.scratch, { name: 'Counter', source: '// bit.circ\ninput d\noutput q = d\n\n// main.circ\ninput clk\noutput q = clk\n', now: 3000, keep: env.activeId });
      env.scratch = created.list; made = created.created!.id; env.activeId = made; env.activeFile = 'main.circ';
      env.moduleFaces[key(made, 'bit.circ')] = { face: 'led' } as never;
    });
    const details = log.details()!;
    expect(details.files).toEqual([
      { project: 'Counter', projectId: made, path: 'bit.circ', status: 'new', added: 2, removed: 0 },
      { project: 'Counter', projectId: made, path: 'main.circ', status: 'new', added: 2, removed: 0 },
    ]);
    expect(details.faces).toEqual([]);
    expect(at.projectId).toBe(id);
  });

  test('keeping or reverting empties the lists', () => {
    for (const settle of ['keep', 'revert'] as const) {
      const { log, agent, ops } = begun();
      agent(() => ops([insert('half.circ', '// agent\n')]));
      ops([insert('main.circ', '// reader\n')]);
      if (settle === 'keep') log.keep(); else log.revert();
      expect(log.details()).toBeNull();
    }
  });

  test('between two states: the same state lists nothing', () => {
    const { env } = workspace();
    expect(changesBetween(snapshot(env), snapshot(env))).toEqual(EMPTY_LIST);
  });
});
