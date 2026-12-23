// The words the chat panel puts in front of the reader.
import { describe, expect, test } from 'bun:test';
import { describeChanges, describeConfirmation, describeTool } from '../src/scripts/agent/panel.ts';

const none = { projectsAdded: [], projectsRemoved: [], projectsChanged: [], projectSwitched: false, entryChanged: false, preloadsChanged: false, facesChanged: false };

describe('what a revert would undo', () => {
  test('names every kind of change the checkpoint covers', () => {
    const text = describeChanges({ projectsAdded: ['New'], projectsRemoved: ['Old'], projectsChanged: ['Mine'], projectSwitched: true, entryChanged: true, preloadsChanged: true, facesChanged: true });
    for (const part of ['edited Mine', 'created New', 'removed Old', 'switched project', 'changed the open file', 'changed chip faces', 'changed memory preloads']) expect(text).toContain(part);
  });
  test('one change reads as one sentence', () => {
    expect(describeChanges({ ...none, facesChanged: true })).toBe('The agent changed chip faces.');
  });
});

describe('what the agent asks before doing', () => {
  test('a deletion names the files', () => {
    expect(describeConfirmation({ kind: 'delete_files', files: ['a.circ', 'b.circ'] })).toBe('The agent wants to delete a.circ, b.circ.');
  });
  test('a new project names itself and its files', () => {
    expect(describeConfirmation({ kind: 'create_project', name: 'Adder', files: ['main.circ'] })).toBe('The agent wants to create a new project, "Adder", with main.circ.');
  });
});

describe('a tool step', () => {
  test('a project update lists its operations', () => {
    expect(describeTool('circ_update_project', { operations: [{ kind: 'edit', name: 'a.circ' }, { kind: 'rename', name: 'b.circ', newName: 'c.circ' }, { kind: 'delete', name: 'd.circ' }] })).toBe('edit a.circ, rename b.circ → c.circ, delete d.circ');
  });
  test('other tools read as their name and target', () => {
    expect(describeTool('circ_read_file', { name: 'main.circ' })).toBe('read file main.circ');
    expect(describeTool('circ_set_module_face', { file: 'reg.circ', face: 'number' })).toBe('set module face reg.circ');
    expect(describeTool('circ_get_status', {})).toBe('get status');
  });
});
