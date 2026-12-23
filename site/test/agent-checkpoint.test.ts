// The checkpoint behind the embedded agent's Keep and Revert, at the level of
// the stored envelope. Each test makes one kind of change with the store's own
// functions, the ones the page's agent handlers call, and checks that a revert
// puts the envelope back. The same changes are driven through the real page
// handlers by evals/checks/checkpoint-page.mjs of the circ-services repository.
import { describe, expect, test } from 'bun:test';
import { CheckpointLog, restoreInto, sameState, snapshot, summarize, summaryIsEmpty, type Checkpointed } from '../src/scripts/agent/checkpoint.ts';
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
