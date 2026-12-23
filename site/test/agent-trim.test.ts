import { describe, expect, test } from 'bun:test';
import { trimForModel } from '../src/scripts/agent/trim.ts';
import type { VerificationPage, WaitResult, WorkspaceChangeResult } from '../src/scripts/playground-contract.ts';

const inputs = { target: { projectId: 'scratch:a', sourceRevision: 'source:4', entryFile: 'main.circ', targetEpoch: 'target:2' }, optionsRevision: 'options:1', imageRevision: null, artifactId: 'artifact:3', liveStateRevision: null };
const value = (bits: string) => ({ bits }) as unknown as VerificationPage['steps'][number]['assertions'][number]['expected']['state'];
const assertion = (name: string, want: string, got: string) => ({ expectationIndex: 0, expected: { kind: 'pin' as const, name, address: null, state: value(want) }, actual: { kind: 'pin' as const, name, address: null, state: value(got) }, passed: want === got, error: null });
const page = (steps: VerificationPage['steps'], state: VerificationPage['summary']['state'], nextCursor: string | null = null): VerificationPage => ({
  operationId: 'op:9', resultId: 'result:9', observationRevision: 'obs:1', inputs: inputs as VerificationPage['inputs'],
  artifactValidation: { operationId: 'op:8', inputs: inputs as VerificationPage['inputs'], counts: { errors: 0, warnings: 0 } as never }, imageRevision: 'image:1',
  summary: { operationId: 'op:9', state, cases: 1, steps: steps.length, assertions: steps.length, passedAssertions: steps.filter((step) => step.state === 'passed').length, failedAssertions: steps.filter((step) => step.state === 'failed').length, notRunSteps: 0, elapsedMs: 12 },
  steps, nextCursor,
});
const size = (value: unknown) => JSON.stringify(value).length;

describe('what the model is shown of a tool result', () => {
  test('a verification that passed is its summary, with no step', () => {
    const steps = Array.from({ length: 12 }, (_, index) => ({ caseId: 'count', stepId: `edge ${index}`, state: 'passed' as const, actionsCompleted: 2, assertions: [assertion('q', '1', '1')] }));
    const whole = page(steps, 'passed');
    const shown = trimForModel('circ_get_verification', { ok: true, data: whole });
    expect(shown).toEqual({ ok: true, data: { operationId: 'op:9', summary: { state: 'passed', cases: 1, steps: 12, assertions: 12, passedAssertions: 12, failedAssertions: 0, notRunSteps: 0 }, passedStepsOnThisPage: 12, steps: [], nextCursor: null } });
    expect(size(shown)).toBeLessThan(size(whole) / 8);
  });

  test('a verification that failed keeps each step that did not pass, with what was expected and what was read', () => {
    const whole = page([
      { caseId: 'clear', stepId: 'clr high', state: 'passed', actionsCompleted: 3, assertions: [assertion('q', '0', '0')] },
      { caseId: 'clear', stepId: 'clr released', state: 'failed', actionsCompleted: 1, assertions: [assertion('q', '0', 'x'), assertion('ready', '1', '1')] },
      { caseId: 'clear', stepId: 'rising edge', state: 'not_run', actionsCompleted: 0, assertions: [] },
    ], 'failed', 'cursor:2');
    const shown = trimForModel('circ_get_verification', { ok: true, data: whole });
    expect(shown.ok && shown.data).toEqual({
      operationId: 'op:9',
      summary: { state: 'failed', cases: 1, steps: 3, assertions: 3, passedAssertions: 1, failedAssertions: 1, notRunSteps: 0 },
      passedStepsOnThisPage: 1,
      steps: [
        { caseId: 'clear', stepId: 'clr released', state: 'failed', actionsCompleted: 1, assertions: [{ expected: { kind: 'pin', name: 'q', address: null, state: value('0') }, actual: { kind: 'pin', name: 'q', address: null, state: value('x') } }] },
        { caseId: 'clear', stepId: 'rising edge', state: 'not_run', actionsCompleted: 0, assertions: [] },
      ],
      // More pages may hold more failures: the cursor is kept.
      nextCursor: 'cursor:2',
    });
  });

  const changed = (over: Partial<WorkspaceChangeResult> = {}): WorkspaceChangeResult => ({
    disposition: 'updated', workspaceRevision: 'workspace:7', project: { id: 'scratch:a', name: 'Counter', kind: 'scratch', active: true, version: { revision: 'project:7', sourceRevision: 'source:7', imageRevision: 'image:1' } as never, fileCount: 3 },
    target: inputs.target as never, compileSettings: { revision: 'options:1', warningsAsErrors: false }, entryFile: 'main.circ', forkedFromProjectId: null, previousProjectId: null, warnings: [],
    operationIds: { analyze: 'op:10', compile: 'op:11' }, persistence: { state: 'saved', enabled: true, persistedActive: { projectId: 'scratch:a', projectRevision: 'project:7', sourceRevision: 'source:7', sourceStored: 'inline' }, notices: [] }, ...over,
  });

  test('a change is what happened and to which project, without revisions or receipts', () => {
    for (const name of ['circ_update_project', 'circ_select_entry', 'circ_create_project', 'circ_set_compile_settings']) {
      expect(trimForModel(name, { ok: true, data: changed() })).toEqual({ ok: true, data: { disposition: 'updated', entryFile: 'main.circ', project: { id: 'scratch:a', name: 'Counter', fileCount: 3 } } });
    }
    expect(JSON.stringify(trimForModel('circ_update_project', { ok: true, data: changed() }))).not.toContain('Revision');
  });

  test('a change keeps a warning, and says when it was not saved', () => {
    const shown = trimForModel('circ_update_project', { ok: true, data: changed({ warnings: [{ kind: 'imports_not_rewritten', oldName: 'a.circ', newName: 'b.circ' }], persistence: { state: 'memory_only', enabled: false, persistedActive: null, notices: [{ kind: 'disabled', reason: 'quota' }] } }) });
    expect(shown.ok && shown.data).toMatchObject({ warnings: [{ kind: 'imports_not_rewritten', oldName: 'a.circ', newName: 'b.circ' }], persistence: { state: 'memory_only', notices: [{ kind: 'disabled', reason: 'quota' }] } });
  });

  test('a wait is the operation without its inputs and its clock', () => {
    const whole = { wait: 'terminal', operation: { id: 'op:11', kind: 'compile', inputs, state: 'diagnostics', createdAt: 1, startedAt: 2, finishedAt: 3, counts: { errors: 1, warnings: 0 }, failure: null, refusal: null, supersededBy: null, supersededReason: null, artifactId: null, sessionId: null, truthScope: null, truthPath: null } } as unknown as WaitResult;
    expect(trimForModel('circ_wait_for_operation', { ok: true, data: whole })).toEqual({ ok: true, data: { wait: 'terminal', operation: { id: 'op:11', kind: 'compile', state: 'diagnostics', counts: { errors: 1, warnings: 0 } } } });
    const failed = { wait: 'terminal', operation: { ...(whole.operation as object), state: 'failed', failure: { kind: 'oom', message: 'out of memory', libraryStatus: 3 } } };
    expect(trimForModel('circ_wait_for_operation', { ok: true, data: failed })).toMatchObject({ data: { operation: { failure: { kind: 'oom', message: 'out of memory' } } } });
  });

  test('a refusal and every other result are as they came', () => {
    const refusal = { ok: false as const, error: { code: 'REVISION_CONFLICT', message: 'Source changed.' } };
    expect(trimForModel('circ_update_project', refusal)).toBe(refusal);
    const status = { ok: true as const, data: { project: { id: 'scratch:a' }, workspaceRevision: 'workspace:7' } };
    expect(trimForModel('circ_get_status', status)).toBe(status);
    const read = { ok: true as const, data: { text: 'input a\n', sourceRevision: 'source:7' } };
    expect(trimForModel('circ_read_file', read)).toBe(read);
  });
});
