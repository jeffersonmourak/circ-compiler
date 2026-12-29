// What counts as an untouched project: the one case in which the agent builds
// in place without asking about a new project.
import { describe, expect, test } from 'bun:test';
import { openProject } from '../src/scripts/agent/open-project.ts';
import { NEW_PROJECT_SOURCE } from '../src/utils/playground-store.ts';

const page = (project: { name: string; kind: string }, files: Record<string, string>, calls: string[] = []) => ({
  callTool: async (name: string, input: Record<string, unknown>) => {
    calls.push(name);
    if (name === 'circ_read_project') return { ok: true, data: { project, files: Object.keys(files).map((file) => ({ name: file })) } };
    if (name === 'circ_read_file') return { ok: true, data: { text: files[input.name as string], eof: true } };
    return { ok: false, error: { code: 'UNKNOWN_TOOL', message: name } };
  },
});

describe('the open project', () => {
  test('is untouched under the default name with only the starting file as the page wrote it', async () => {
    expect(await openProject(page({ name: 'Untitled', kind: 'scratch' }, { 'main.circ': NEW_PROJECT_SOURCE }))).toEqual({ name: 'Untitled', untouched: true });
    expect(await openProject(page({ name: 'Untitled 3', kind: 'scratch' }, { 'main.circ': NEW_PROJECT_SOURCE }))).toEqual({ name: 'Untitled 3', untouched: true });
  });

  test('is touched once it is renamed, edited, given a second file, or is not the reader\'s own', async () => {
    expect((await openProject(page({ name: 'Adder', kind: 'scratch' }, { 'main.circ': NEW_PROJECT_SOURCE })))?.untouched).toBe(false);
    expect((await openProject(page({ name: 'Untitled', kind: 'scratch' }, { 'main.circ': `${NEW_PROJECT_SOURCE}// mine\n` })))?.untouched).toBe(false);
    expect((await openProject(page({ name: 'Untitled', kind: 'scratch' }, { 'main.circ': NEW_PROJECT_SOURCE, 'half.circ': 'input a\n' })))?.untouched).toBe(false);
    expect((await openProject(page({ name: 'Untitled', kind: 'example' }, { 'main.circ': NEW_PROJECT_SOURCE })))?.untouched).toBe(false);
    expect((await openProject(page({ name: 'Untitled copy', kind: 'scratch' }, { 'main.circ': NEW_PROJECT_SOURCE })))?.untouched).toBe(false);
  });

  test('reads the file only when the name and the file count could be a new project\'s', async () => {
    const calls: string[] = [];
    await openProject(page({ name: 'Adder', kind: 'scratch' }, { 'main.circ': NEW_PROJECT_SOURCE }, calls));
    expect(calls).toEqual(['circ_read_project']);
  });

  test('counts as touched when the page cannot read it, and is unknown when the project cannot be read', async () => {
    const broken = { callTool: async (name: string) => (name === 'circ_read_project' ? { ok: true, data: { project: { name: 'Untitled', kind: 'scratch' }, files: [{ name: 'main.circ' }] } } : { ok: false, error: { code: 'X', message: 'x' } }) };
    expect(await openProject(broken)).toEqual({ name: 'Untitled', untouched: false });
    expect(await openProject({ callTool: async () => ({ ok: false, error: { code: 'X', message: 'x' } }) })).toBeNull();
  });
});
