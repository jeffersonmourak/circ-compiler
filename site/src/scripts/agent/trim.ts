// What the model is shown of a tool result. The contract's results are whole,
// for callers that keep revisions and receipts. The model keeps neither: the
// loop fills in every revision, and a chat pays for each token of a result on
// every later call. Three results made up most of a long chat, and are cut to
// what the model acts on. Nothing here touches a refusal.
import type { ToolOutcome } from './loop.ts';

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
/** The named fields that are present and not null. */
const pick = (from: Record<string, unknown>, names: string[]): Record<string, unknown> => Object.fromEntries(names.filter((name) => from[name] !== undefined && from[name] !== null).map((name) => [name, from[name]]));

/** A verification page: the summary, and only the steps that did not pass,
 *  each with only the assertions that did not pass. */
function verification(data: Record<string, unknown>): Record<string, unknown> {
  const steps = Array.isArray(data.steps) ? data.steps.filter(isRecord) : [];
  const failing = steps.filter((step) => step.state !== 'passed').map((step) => ({
    ...pick(step, ['caseId', 'stepId', 'state', 'actionsCompleted']),
    assertions: (Array.isArray(step.assertions) ? step.assertions.filter(isRecord) : []).filter((assertion) => assertion.passed !== true).map((assertion) => pick(assertion, ['expected', 'actual', 'error'])),
  }));
  return {
    ...pick(data, ['operationId']),
    summary: isRecord(data.summary) ? pick(data.summary, ['state', 'cases', 'steps', 'assertions', 'passedAssertions', 'failedAssertions', 'notRunSteps']) : data.summary,
    passedStepsOnThisPage: steps.length - failing.length,
    steps: failing,
    nextCursor: data.nextCursor ?? null,
  };
}

/** A change to the workspace: what happened and to which project. The compile
 *  check the loop adds says whether it built. */
function change(data: Record<string, unknown>): Record<string, unknown> {
  const notices = isRecord(data.persistence) && Array.isArray(data.persistence.notices) ? data.persistence.notices : [];
  return {
    ...pick(data, ['disposition', 'entryFile', 'forkedFromProjectId']),
    ...(isRecord(data.project) ? { project: pick(data.project, ['id', 'name', 'fileCount']) } : {}),
    ...(Array.isArray(data.warnings) && data.warnings.length > 0 ? { warnings: data.warnings } : {}),
    // Only when something was not saved, or something was evicted to save it.
    ...(isRecord(data.persistence) && (data.persistence.state === 'memory_only' || notices.length > 0) ? { persistence: { state: data.persistence.state, notices } } : {}),
  };
}

/** A finished or timed-out wait: the operation without its inputs and clock. */
function wait(data: Record<string, unknown>): Record<string, unknown> {
  if (!isRecord(data.operation)) return data;
  const { inputs: _inputs, createdAt: _created, startedAt: _started, finishedAt: _finished, ...rest } = data.operation;
  return { wait: data.wait, operation: pick(rest, Object.keys(rest)) };
}

/** The result as the model sees it. Any other tool's result, and every refusal, is unchanged. */
export function trimForModel(name: string, outcome: ToolOutcome): ToolOutcome {
  if (!outcome.ok || !isRecord(outcome.data)) return outcome;
  const data = outcome.data;
  if (name === 'circ_get_verification' && Array.isArray(data.steps)) return { ok: true, data: verification(data) };
  if (name === 'circ_wait_for_operation') return { ok: true, data: wait(data) };
  if (typeof data.disposition === 'string' && isRecord(data.project) && 'workspaceRevision' in data) return { ok: true, data: change(data) };
  return outcome;
}
