// A refused tool input says where it went wrong, what belongs there and what
// arrived. Checked against the real descriptors, with the inputs an agent sent.
import { describe, expect, test } from 'bun:test';
import { updateProjectDescriptor } from '../src/scripts/agent-tools/authoring.ts';
import { matchesSchema, schemaProblem, shown } from '../src/scripts/agent-tools/schema-problem.ts';
import { driveDescriptor, updateMemoryDescriptor } from '../src/scripts/agent-tools/simulation.ts';
import { runVerificationDescriptor } from '../src/scripts/agent-tools/verification.ts';

const revisions = { projectId: 'p', expectedSourceRevision: 's', expectedTargetEpoch: 't' };

describe('a schema mismatch is explained', () => {
  test('operations sent as JSON text', () => {
    const input = { ...revisions, operations: '[{"kind":"create","name":"full_adder.circ","body":"input a"}]' };
    expect(matchesSchema(updateProjectDescriptor.inputSchema, input)).toBe(false);
    expect(schemaProblem(updateProjectDescriptor.inputSchema, input)).toBe('operations must be an array, but it arrived as a string holding JSON text. Pass the array itself, not text; received "[{\\"kind\\":\\"create\\",\\"name\\":\\"full_adder.circ\\",\\"body\\":\\"input a\\"}]". Expected: An array of operation objects, applied in order, all or nothing. Each item is one of the five kinds: edit, replace, create, rename, delete.');
  });

  test('an operation is told apart by its kind', () => {
    const problem = (operation: unknown) => schemaProblem(updateProjectDescriptor.inputSchema, { ...revisions, operations: [operation] });
    expect(problem({ kind: 'replace', name: 'main.circ', body: 'x' })).toBeNull();
    expect(problem({ kind: 'edit', name: 'main.circ', edits: [{ from: 0, to: 4, text: 'x' }] })).toBeNull();
    expect(problem({ kind: 'write', name: 'main.circ' })).toBe('operations[0]: kind must be one of "edit", "replace", "create", "rename", "delete"; received "write". Expected: An array of operation objects, applied in order, all or nothing. Each item is one of the five kinds: edit, replace, create, rename, delete.');
    expect(problem({ kind: 'replace', name: 'main.circ' })).toBe('operations[0] is missing "body"; received {"kind":"replace","name":"main.circ"}. Expected: Replace the whole text of an existing file with body. Use this to rewrite a file; it needs no offsets.');
    expect(problem({ kind: 'edit', name: 'main.circ', edits: [{ from: '0', to: 4, text: 'x' }] })).toContain('operations[0].edits[0].from must be a number; received a string, "0".');
    expect(problem({ kind: 'delete', name: 'main.circ', force: true })).toBe('operations[0] has a property this tool does not take, "force"; it takes "kind", "name". Expected: Delete a file.');
  });

  test('a verification case that guesses the shape', () => {
    const base = { ...revisions, expectedArtifactId: 'a', expectedImageRevision: 'i' };
    const good = { id: 'and', initialization: 'low', sourcePreloads: 'current', steps: [{ id: 'both high', actions: [{ kind: 'drive', pin: 'a', value: '1' }], expect: [{ kind: 'pin', name: 'y', value: '1' }] }] };
    expect(schemaProblem(runVerificationDescriptor.inputSchema, { ...base, cases: [good] })).toBeNull();
    // What the eval runs showed an agent sending.
    const guessed = schemaProblem(runVerificationDescriptor.inputSchema, { ...base, cases: [{ name: 'mux truth table', steps: [{ assign: { a: '0' }, expect: { y: '0' } }] }] });
    expect(guessed).toStartWith('cases[0] is missing "id", "initialization", "sourcePreloads"; received {"name":"mux truth table","steps":[{"assign":{"a":"0"},"expect":{"y":"0"}}]}. Expected: A case is { id, initialization, sourcePreloads, steps }. Example: ');
    const step = schemaProblem(runVerificationDescriptor.inputSchema, { ...base, cases: [{ ...good, steps: [{ id: 's', assign: { a: '1' }, expect: [] }] }] });
    expect(step).toStartWith('cases[0].steps[0] is missing "actions"; received {"id":"s","assign":{"a":"1"},"expect":[]}. Expected: A step is { id, actions, expect }');
    const action = schemaProblem(runVerificationDescriptor.inputSchema, { ...base, cases: [{ ...good, steps: [{ id: 's', actions: [{ kind: 'set', pin: 'a', value: '1' }], expect: [] }] }] });
    expect(action).toStartWith('cases[0].steps[0].actions[0]: kind must be one of "drive", "poke", "clear", "load", "reset"; received "set".');
    expect(schemaProblem(runVerificationDescriptor.inputSchema, { ...base, cases: [{ ...good, initialization: 'zero' }] })).toStartWith('cases[0].initialization must be one of "floating", "low"; received "zero".');
    expect(schemaProblem(runVerificationDescriptor.inputSchema, { ...base, cases: [] })).toStartWith('cases must hold at least 1 item; it holds 0.');
  });

  test('missing and unknown top-level arguments, and wrong types', () => {
    const live = { projectId: 'p', expectedTargetEpoch: 't', expectedArtifactId: 'a', expectedSessionId: 's', expectedLiveStateRevision: 'l' };
    expect(schemaProblem(driveDescriptor.inputSchema, { ...live })).toStartWith('The input is missing "assignments"; received {"projectId":"p",');
    expect(schemaProblem(driveDescriptor.inputSchema, { ...live, assignments: [{ pin: 'a', value: 1 }] })).toBe('assignments[0].value must be a string; received a number, 1.');
    expect(schemaProblem(updateMemoryDescriptor.inputSchema, { ...live, memory: 'table', action: { kind: 'poke', address: '5' } })).toBe('action is missing "value"; received {"kind":"poke","address":"5"}.');
    expect(schemaProblem(updateMemoryDescriptor.inputSchema, { ...live, memory: 'table', action: { kind: 'write' } })).toBe('action: kind must be one of "poke", "clear", "load"; received "write".');
    expect(schemaProblem(driveDescriptor.inputSchema, 'x')).toBe('The input must be an object; received a string, "x".');
  });

  test('what arrived is cut short', () => {
    expect(shown('z'.repeat(200))).toHaveLength(96);
    expect(shown(undefined)).toBe('undefined');
  });
});
