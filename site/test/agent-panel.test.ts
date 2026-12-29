// The words the chat panel puts in front of the reader.
import { describe, expect, test } from 'bun:test';
import { EMPTY_TEXT, FOOT_TEXT, REVIEW_TEXT, describeSettled, HANDOVER_TEXT, KEEPING_TEXT, describeChanges, describeLeaving, describeConfirmation, describeHandover, describeTool } from '../src/scripts/agent/panel.ts';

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
  test('a deletion says which file, that Revert brings it back, and what each answer does', () => {
    expect(describeConfirmation({ kind: 'delete_files', files: ['carry.circ'] })).toEqual({
      title: 'Delete carry.circ?',
      body: 'The agent wants to delete this file. Revert brings it back until you keep the change.',
      yes: 'Delete file', no: 'Don’t delete', waiting: 'Waiting for your answer…',
    });
  });
  test('several files are each named', () => {
    const said = describeConfirmation({ kind: 'delete_files', files: ['a.circ', 'b.circ', 'c.circ'] });
    expect(said.title).toBe('Delete a.circ, b.circ and c.circ?');
    expect(said.body).toBe('The agent wants to delete these files. Revert brings them back until you keep the change.');
    expect(said.yes).toBe('Delete files');
  });
  test('a new project is asked about by the name it will have, and the open project is named as staying', () => {
    expect(describeConfirmation({ kind: 'create_project', name: 'Counter', files: ['main.circ'], finalName: 'Counter 2', stays: 'Half-adder' })).toEqual({
      title: 'Create a new project “Counter 2”?',
      body: 'Half-adder stays as it is. The agent then works only in the new project.',
      yes: 'Create project', no: 'Use this project', waiting: 'Waiting for your answer…',
    });
  });
  test('without the page\'s word on either, the asked name and a plain phrase stand in', () => {
    const said = describeConfirmation({ kind: 'create_project', name: 'Counter', files: [] });
    expect(said.title).toBe('Create a new project “Counter”?');
    expect(said.body.startsWith('This project stays as it is.')).toBe(true);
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
    expect(KEEPING_TEXT.interrupted.lines).toEqual(['The page was reloaded part-way through a reply.', 'Retry carries on with the same message.']);
    expect(KEEPING_TEXT.notKept).toBe('The chat you had here could not be kept. This project’s chat is open in another tab, and a project has one chat.');
  });
});

describe('the words around the transcript', () => {
  test('each way to begin fills the composer with a sentence of its own', () => {
    expect(EMPTY_TEXT.starters.map((starter) => starter.key)).toEqual(['explain', 'build', 'table']);
    expect(new Set(EMPTY_TEXT.starters.map((starter) => starter.prompt)).size).toBe(3);
    for (const starter of EMPTY_TEXT.starters) expect(starter.prompt.length).toBeGreaterThan(starter.title.length);
  });

  test('the empty state and the footer promise only what the checkpoint does', () => {
    expect(EMPTY_TEXT.body).toContain('checkpoint you can revert to');
    expect(FOOT_TEXT).toBe('Keep or revert every change');
  });

  test('the revert warning says the reader\'s own edits go too', () => {
    expect(REVIEW_TEXT.warnBody).toContain('your own edits since then are lost too');
    expect(REVIEW_TEXT.body).toBe('Revert restores the project as it was.');
  });

  test('the line left after Keep or Revert names what the change was', () => {
    expect(describeSettled('kept', 'The agent edited Half-adder.')).toBe('Kept · edited Half-adder');
    expect(describeSettled('reverted', 'The agent made changes.')).toBe('Reverted · made changes');
  });
});

describe('the rows of the Keep and Revert card', () => {
  const file = (more: object) => ({ project: 'Adder', projectId: 'p1', path: 'main.circ', status: 'changed' as const, added: 0, removed: 0, ...more });
  test('each status has its tag, and counts only the lines it can have', async () => {
    const { describeFile } = await import('../src/scripts/agent/panel.ts');
    expect(describeFile(file({ added: 12, removed: 4 }))).toEqual({ tag: 'edited', counts: '+12 −4' });
    expect(describeFile(file({ status: 'new', added: 9 }))).toEqual({ tag: 'new', counts: '+9' });
    expect(describeFile(file({ status: 'deleted', removed: 7 }))).toEqual({ tag: 'deleted', counts: '−7' });
    expect(describeFile(file({ status: 'renamed', from: 'add.circ' }))).toEqual({ tag: 'was add.circ', counts: '' });
    expect(describeFile(file({ status: 'renamed', from: 'add.circ', added: 2, removed: 1 }))).toEqual({ tag: 'was add.circ', counts: '+2 −1' });
  });
  test('faces, memory images and what is open are listed beside the files', async () => {
    const { describeAlso } = await import('../src/scripts/agent/panel.ts');
    const named = (name: string) => ({ project: 'Adder', projectId: 'p1', file: `${name}.circ`, name });
    expect(describeAlso({ files: [], faces: [named('full_adder')], preloads: [named('boot')] }, { projectSwitched: false, entryChanged: true })).toEqual(['Face of full_adder', 'Memory image of boot', 'The open file']);
    expect(describeAlso({ files: [], faces: [], preloads: [] })).toEqual([]);
  });
});
