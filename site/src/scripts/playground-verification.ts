import type { VerificationAssertionResult, VerificationCase, VerificationPage, VerificationStepResult, VerificationSummary, WorkInputs } from './playground-contract.ts';
import type { MemRef, PinRef, SimSession } from './sim-session.ts';
import { addressProblem, canonical, imageBytes, parseDriveValue, received, signal, valueProblem } from './playground-simulation.ts';

export const VERIFICATION_YIELD_ACTIONS = 32;
export const MAX_RETAINED_VERIFICATION_RESULTS = 16;
export const MAX_RETAINED_VERIFICATION_BYTES = 1024 * 1024;
export const MAX_VERIFICATION_RESULT_BYTES = 512 * 1024;

export interface VerificationShape { pins: readonly PinRef[]; memories: readonly MemRef[]; }
export interface VerificationRuntime {
  create(caseInput: VerificationCase): Promise<SimSession>;
  now(): number;
  yield(): Promise<void>;
  cancelled(): boolean;
}
export interface VerificationResult {
  operationId: string; resultId: string; inputs: WorkInputs; imageRevision: string; artifactValidation: VerificationPage['artifactValidation'];
  summary: VerificationSummary; steps: VerificationStepResult[];
}

const invalid = (message: string) => ({ ok: false as const, message });
const validId = (id: unknown) => typeof id === 'string' && id.length > 0 && id.length <= 80 && !/[\u0000-\u001f\u007f-\u009f]/.test(id);

/** How a case is written, said in every refusal of one. */
export const CASE_SHAPE = 'A case is { id, initialization: "floating" or "low", sourcePreloads: "current" or "none", steps: [{ id, actions: [{ kind: "drive", pin, value }], expect: [{ kind: "pin", name, value }] }] }.';

const names = (items: readonly { name: string }[]) => (items.length ? items.map((item) => item.name).join(', ') : 'none');

/** Fully validate before a disposable runtime is allocated. A refusal says
 *  where the problem is, what was received, and what belongs there. */
export function validateVerification(cases: unknown, shape: VerificationShape) {
  if (!Array.isArray(cases) || cases.length < 1 || cases.length > 128) return invalid(`cases must be an array of 1 to 128 cases; received ${Array.isArray(cases) ? `${cases.length} cases` : received(cases)}. ${CASE_SHAPE}`);
  let actions = 0; let assertions = 0; let steps = 0;
  const caseIds = new Set<string>();
  const pin = (name: unknown) => typeof name === 'string' ? shape.pins.find((item) => item.name === name) : undefined;
  const mem = (name: unknown) => typeof name === 'string' ? shape.memories.find((item) => item.name === name) : undefined;
  const inputs = shape.pins.filter((item) => item.kind === 'in');
  const noMemory = (where: string, name: unknown) => invalid(`${where}: ${received(name)} is not a root memory of this circuit. Its root memories: ${names(shape.memories)}.`);
  for (let ci = 0; ci < cases.length; ci += 1) {
    const c = cases[ci] as VerificationCase; const at = `cases[${ci}]`;
    if (!c || typeof c !== 'object') return invalid(`${at} must be an object; received ${received(c)}. ${CASE_SHAPE}`);
    if (!validId(c.id)) return invalid(`${at}.id must be a name of 1 to 80 characters with no control characters; received ${received(c.id)}. ${CASE_SHAPE}`);
    if (caseIds.has(c.id)) return invalid(`${at}.id ${received(c.id)} is used by an earlier case. Every case id must differ.`);
    if (c.initialization !== 'floating' && c.initialization !== 'low') return invalid(`${at}.initialization must be "floating" or "low"; received ${received(c.initialization)}. ${CASE_SHAPE}`);
    if (c.sourcePreloads !== 'current' && c.sourcePreloads !== 'none') return invalid(`${at}.sourcePreloads must be "current" or "none"; received ${received(c.sourcePreloads)}. ${CASE_SHAPE}`);
    if (!Array.isArray(c.steps)) return invalid(`${at}.steps must be an array of steps; received ${received(c.steps)}. ${CASE_SHAPE}`);
    caseIds.add(c.id);
    if (c.images !== undefined && !Array.isArray(c.images)) return invalid(`${at}.images must be an array of { memory, hex }; received ${received(c.images)}.`);
    if ((c.images?.length ?? 0) > 16) return invalid(`${at}.images may hold at most 16 images; it holds ${c.images!.length}.`);
    const imageNames = new Set<string>();
    for (let ii = 0; ii < (c.images?.length ?? 0); ii += 1) {
      const image = c.images![ii]!; const where = `${at}.images[${ii}]`;
      const target = mem(image?.memory);
      if (!target) return noMemory(where, image?.memory);
      if (imageNames.has(image.memory)) return invalid(`${where}: memory ${image.memory} already has an image in this case.`);
      const bytes = imageBytes(image.hex, target);
      if (!bytes.ok) return invalid(`${where}: the image for ${image.memory} is refused: ${bytes.message}`);
      imageNames.add(image.memory);
    }
    const stepIds = new Set<string>();
    for (let si = 0; si < c.steps.length; si += 1) {
      const step = c.steps[si]!; const sat = `${at}.steps[${si}]`;
      const stepShape = 'A step is { id, actions: [...], expect: [...] }, with at least one action or expectation.';
      if (!step || typeof step !== 'object') return invalid(`${sat} must be an object; received ${received(step)}. ${stepShape}`);
      if (!validId(step.id)) return invalid(`${sat}.id must be a name of 1 to 80 characters; received ${received(step.id)}. ${stepShape}`);
      if (stepIds.has(step.id)) return invalid(`${sat}.id ${received(step.id)} is used by an earlier step of this case. Every step id in a case must differ.`);
      if (!Array.isArray(step.actions)) return invalid(`${sat}.actions must be an array, which may be empty; received ${received(step.actions)}. ${stepShape}`);
      if (!Array.isArray(step.expect)) return invalid(`${sat}.expect must be an array, which may be empty; received ${received(step.expect)}. ${stepShape}`);
      if (step.actions.length + step.expect.length === 0) return invalid(`${sat} has no actions and no expectations. ${stepShape}`);
      stepIds.add(step.id); steps += 1; actions += step.actions.length; assertions += step.expect.length;
      for (let ai = 0; ai < step.actions.length; ai += 1) {
        const action = step.actions[ai]!; const where = `${sat}.actions[${ai}]`;
        if (!action || typeof action.kind !== 'string') return invalid(`${where} must be an object with a kind: "drive", "poke", "clear", "load" or "reset"; received ${received(action)}.`);
        if (action.kind === 'drive') {
          const target = pin(action.pin);
          if (!target || target.kind !== 'in') return invalid(`${where}: ${received(action.pin)} is not a root input pin${target ? '; it is an output, which cannot be driven' : ''}. The root inputs: ${names(inputs)}.`);
          const problem = valueProblem(`Pin ${target.name}`, target.width, 'value', action.value) ?? (action.defined === undefined ? null : valueProblem(`Pin ${target.name}`, target.width, 'defined', action.defined));
          if (problem) return invalid(`${where}: ${problem}`);
        } else if (action.kind === 'poke') {
          const target = mem(action.memory);
          if (!target) return noMemory(where, action.memory);
          const problem = addressProblem(target.name, target.addrWidth, action.address) ?? valueProblem(`Memory ${target.name}`, target.width, 'value', action.value) ?? (action.defined === undefined ? null : valueProblem(`Memory ${target.name}`, target.width, 'defined', action.defined));
          if (problem) return invalid(`${where}: ${problem}`);
        } else if (action.kind === 'clear') { if (!mem(action.memory)) return noMemory(where, action.memory); }
        else if (action.kind === 'load') {
          const target = mem(action.memory);
          if (!target) return noMemory(where, action.memory);
          const bytes = imageBytes(action.hex, target);
          if (!bytes.ok) return invalid(`${where}: the image for ${target.name} is refused: ${bytes.message}`);
        } else if (action.kind !== 'reset') return invalid(`${where}.kind must be "drive", "poke", "clear", "load" or "reset"; received ${received((action as { kind: unknown }).kind)}.`);
      }
      for (let ei = 0; ei < step.expect.length; ei += 1) {
        const expectation = step.expect[ei]!; const where = `${sat}.expect[${ei}]`;
        if (!expectation || (expectation.kind !== 'pin' && expectation.kind !== 'memory')) return invalid(`${where} must be { kind: "pin", name, value } or { kind: "memory", name, address, value }; received ${received(expectation)}.`);
        if (expectation.kind === 'pin') {
          const target = pin(expectation.name);
          if (!target) return invalid(`${where}: ${received(expectation.name)} is not a root pin of this circuit. Its root pins: ${names(shape.pins)}.`);
          const problem = valueProblem(`Pin ${target.name}`, target.width, 'value', expectation.value) ?? (expectation.defined === undefined ? null : valueProblem(`Pin ${target.name}`, target.width, 'defined', expectation.defined));
          if (problem) return invalid(`${where}: ${problem}`);
        } else {
          const target = mem(expectation.name);
          if (!target) return noMemory(where, expectation.name);
          const problem = addressProblem(target.name, target.addrWidth, expectation.address) ?? valueProblem(`Memory ${target.name}`, target.width, 'value', expectation.value) ?? (expectation.defined === undefined ? null : valueProblem(`Memory ${target.name}`, target.width, 'defined', expectation.defined));
          if (problem) return invalid(`${where}: ${problem}`);
        }
      }
    }
  }
  if (steps < 1) return invalid(`The cases hold no steps. ${CASE_SHAPE}`);
  if (steps > 512 || actions > 2048 || assertions > 2048) return invalid(`The cases hold ${steps} steps, ${actions} actions and ${assertions} expectations; at most 512 steps, 2048 actions and 2048 expectations may run at once.`);
  return { ok: true as const, caseCount: cases.length, stepCount: steps, assertionCount: assertions };
}

function expected(kind: 'pin' | 'memory', name: string, address: string | null, value: string, defined: string | undefined, width: number) {
  const v = parseDriveValue(value)!; const d = defined === undefined ? (1n << BigInt(width)) - 1n : parseDriveValue(defined)!;
  return { kind, name, address, state: canonical(v, d, width) };
}

async function applyImages(session: SimSession, c: VerificationCase) {
  for (const image of c.images ?? []) {
    const mem = session.mems.find((item) => item.name === image.memory)!;
    const bytes = imageBytes(image.hex, mem);
    if (!bytes.ok) throw new Error(bytes.message);
    const loaded = session.loadImage(mem.name, bytes.bytes);
    if (!loaded.ok) throw new Error(`${loaded.code} ${loaded.arg}`);
  }
}

export async function executeVerification(
  operationId: string,
  inputs: WorkInputs,
  imageRevision: string,
  cases: readonly VerificationCase[],
  runtime: VerificationRuntime,
  timeoutMs: number,
  stopOnFailure: boolean,
): Promise<VerificationResult> {
  const started = runtime.now();
  const steps: VerificationStepResult[] = [];
  let passed = 0; let failed = 0; let halted = false; let actionCount = 0; let terminal: VerificationSummary['state'] = 'passed';
  for (const c of cases) {
    if (halted) { for (const step of c.steps) steps.push({ caseId: c.id, stepId: step.id, state: 'not_run', actionsCompleted: 0, assertions: [] }); continue; }
    let session: SimSession | null = null;
    try {
      session = await runtime.create(c);
      await applyImages(session, c);
      if (c.initialization === 'low') {
        for (const pin of session.pins) if (pin.kind === 'in') {
          const set = session.set(pin.name, 0n);
          if (!set.ok) throw new Error(`${set.code} ${set.arg}`);
        }
      }
      for (const step of c.steps) {
        if (halted) { steps.push({ caseId: c.id, stepId: step.id, state: 'not_run', actionsCompleted: 0, assertions: [] }); continue; }
        let completed = 0; let actionError = false;
        for (const action of step.actions) {
          let result: { ok: boolean; code?: string; arg?: string } = { ok: true };
          if (action.kind === 'drive') result = session.set(action.pin, parseDriveValue(action.value)!, action.defined === undefined ? undefined : parseDriveValue(action.defined)!);
          else if (action.kind === 'poke') result = session.poke(action.memory, parseDriveValue(action.address)!, parseDriveValue(action.value)!, action.defined === undefined ? undefined : parseDriveValue(action.defined)!);
          else if (action.kind === 'clear') result = session.clear(action.memory);
          else if (action.kind === 'load') { const mem = session.mems.find((item) => item.name === action.memory)!; const bytes = imageBytes(action.hex, mem); result = bytes.ok ? session.loadImage(action.memory, bytes.bytes) : { ok: false, code: 'E_MEMFMT', arg: bytes.message }; }
          else { await session.reset(); await applyImages(session, c); }
          completed += 1; actionCount += 1;
          if (!result.ok) { actionError = true; terminal = 'error'; break; }
          if (actionCount % VERIFICATION_YIELD_ACTIONS === 0) await runtime.yield();
          if (runtime.cancelled()) { terminal = 'cancelled'; halted = true; break; }
          if (runtime.now() - started >= timeoutMs) { terminal = 'timed_out'; halted = true; break; }
        }
        if (actionError) { steps.push({ caseId: c.id, stepId: step.id, state: 'error', actionsCompleted: completed, assertions: [] }); if (stopOnFailure) halted = true; continue; }
        if (halted) { steps.push({ caseId: c.id, stepId: step.id, state: 'not_run', actionsCompleted: completed, assertions: [] }); continue; }
        const assertions: VerificationAssertionResult[] = [];
        for (let index = 0; index < step.expect.length; index += 1) {
          const exp = step.expect[index]!;
          const target = exp.kind === 'pin' ? session.pins.find((item) => item.name === exp.name)! : session.mems.find((item) => item.name === exp.name)!;
          const address = exp.kind === 'memory' ? exp.address : null;
          const wanted = expected(exp.kind, exp.name, address, exp.value, exp.defined, target.width);
          const actualRead = exp.kind === 'pin' ? session.get(exp.name) : session.peek(exp.name, parseDriveValue(exp.address)!);
          if (!actualRead.ok) { assertions.push({ expectationIndex: index, expected: wanted, actual: null, passed: false, error: { simCode: actualRead.code, arg: actualRead.arg } }); failed += 1; terminal = 'error'; continue; }
          const actual = { kind: exp.kind, name: exp.name, address, state: signal(actualRead.value, target.width) };
          const ok = actual.state.value === wanted.state.value && actual.state.defined === wanted.state.defined;
          assertions.push({ expectationIndex: index, expected: wanted, actual, passed: ok, error: null });
          if (ok) passed += 1; else { failed += 1; terminal = terminal === 'passed' ? 'failed' : terminal; if (stopOnFailure) halted = true; }
          if (halted) break;
        }
        steps.push({ caseId: c.id, stepId: step.id, state: actionError ? 'error' : assertions.some((item) => !item.passed) ? 'failed' : 'passed', actionsCompleted: completed, assertions });
      }
    } catch {
      terminal = 'error';
      const first = c.steps.find((step) => !steps.some((item) => item.caseId === c.id && item.stepId === step.id));
      if (first) steps.push({ caseId: c.id, stepId: first.id, state: 'error', actionsCompleted: 0, assertions: [] });
      halted = stopOnFailure;
    } finally { session?.destroy(); }
  }
  for (const c of cases) for (const step of c.steps) if (!steps.some((item) => item.caseId === c.id && item.stepId === step.id)) steps.push({ caseId: c.id, stepId: step.id, state: 'not_run', actionsCompleted: 0, assertions: [] });
  const summary: VerificationSummary = { operationId, state: terminal, cases: cases.length, steps: steps.length, assertions: passed + failed, passedAssertions: passed, failedAssertions: failed, notRunSteps: steps.filter((step) => step.state === 'not_run').length, elapsedMs: Math.max(0, runtime.now() - started) };
  return { operationId, resultId: `${operationId}:result`, inputs, imageRevision, artifactValidation: { operationId, inputs, counts: null }, summary, steps };
}

export class VerificationResults {
  private readonly values = new Map<string, VerificationResult>();
  admit(result: VerificationResult): boolean {
    const bytes = new TextEncoder().encode(JSON.stringify(result)).byteLength;
    if (bytes > MAX_VERIFICATION_RESULT_BYTES) return false;
    this.values.set(result.operationId, result);
    while (this.values.size > MAX_RETAINED_VERIFICATION_RESULTS || this.totalBytes() > MAX_RETAINED_VERIFICATION_BYTES) this.values.delete(this.values.keys().next().value!);
    return this.values.has(result.operationId);
  }
  get(operationId: string, cursor: string | undefined, limit: number | undefined, observationRevision: string): { ok: true; page: VerificationPage } | { ok: false; reason: 'not_ready' | 'expired' | 'invalid' } {
    const result = this.values.get(operationId);
    if (!result) return { ok: false, reason: 'not_ready' };
    const start = cursor === undefined ? 0 : Number(cursor);
    const count = limit ?? 20;
    if (!Number.isSafeInteger(start) || start < 0 || start > result.steps.length || !Number.isSafeInteger(count) || count < 1 || count > 100) return { ok: false, reason: 'invalid' };
    const records = result.steps.slice(start, start + count);
    return { ok: true, page: { operationId, resultId: result.resultId, observationRevision, inputs: result.inputs, artifactValidation: result.artifactValidation, imageRevision: result.imageRevision, summary: result.summary, steps: records, nextCursor: start + records.length < result.steps.length ? String(start + records.length) : null } };
  }
  private totalBytes() { return [...this.values.values()].reduce((n, value) => n + new TextEncoder().encode(JSON.stringify(value)).byteLength, 0); }
}
