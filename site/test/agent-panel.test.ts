// The words the chat panel puts in front of the reader.
import { describe, expect, test } from 'bun:test';
import { HANDOVER_TEXT, KEEPING_TEXT, describeChanges, describeLeaving, describeConfirmation, describeHandover, describeTool } from '../src/scripts/agent/panel.ts';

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

describe('where one chat ends and the next begins', () => {
  test('the line under the divider says what the new chat starts from', () => {
    expect(describeHandover({ note: 'Building: an adder.', carried: false })).toBe('This chat was full. The new one starts from notes on it and from the project.');
    expect(describeHandover({ note: 'Building: an adder.', carried: true })).toBe('This chat was full. The new one starts from notes on it and from the project. Your last request carries on there.');
  });

  test('a note that could not be written is said, with what to do about it', () => {
    const text = describeHandover({ note: null, carried: false });
    expect(text).toContain('its notes could not be written');
    expect(text).toContain('say again anything it should know');
  });

  test('the divider reads as the boards have no word for it: plainly', () => {
    expect(HANDOVER_TEXT.divider).toBe('Continued in a new chat');
    expect(HANDOVER_TEXT.writing).toBe('Writing notes for a new chat…');
  });
});

describe('where a chat is kept, and leaving it', () => {
  test('the question before a running turn is stopped for a switch names the project', () => {
    expect(describeLeaving('Counter')).toBe('The agent is still working. Stop it and open Counter?');
  });

  test('a chat held by another tab, one that could not be stored, and a dropped undo point are each said plainly', () => {
    expect(KEEPING_TEXT.otherTab).toBe("This project's chat is open in another tab. Use it there, or close that tab to continue here.");
    expect(KEEPING_TEXT.memory).toBe('This chat could not be stored. It will not survive a reload.');
    expect(KEEPING_TEXT.checkpointDropped).toBe('The undo point for this project was dropped to make room. The change stands.');
    expect(KEEPING_TEXT.interrupted.title).toBe('The reply was interrupted.');
  });
});
