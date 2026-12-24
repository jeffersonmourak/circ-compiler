import { describe, expect, test } from 'bun:test';
import { CASE_SHAPE, executeVerification, validateVerification, VerificationResults } from '../src/scripts/playground-verification.ts';
import { SimSession } from '../src/scripts/sim-session.ts';
import { AND_GATE, evaluateAnd, stubRuntime } from './sim-stub.ts';
import type { VerificationCase } from '../src/scripts/playground-contract.ts';

const shape = { pins: [{ name: 'a', id: 0, width: 1, kind: 'in' as const }, { name: 'b', id: 1, width: 1, kind: 'in' as const }, { name: 'out', id: 3, width: 1, kind: 'out' as const }], memories: [] };
const inputs = { target: { projectId: 'scratch:one', sourceRevision: 'source', entryFile: 'main.circ', targetEpoch: 'target' }, optionsRevision: 'verification', imageRevision: 'image', artifactId: 'artifact', liveStateRevision: null };

describe('isolated verification', () => {
  test('verification_preflight_is_total_and_inert', () => {
    expect(validateVerification([], shape).ok).toBe(false);
    expect(validateVerification([{ id: 'bad\n', initialization: 'low', sourcePreloads: 'none', steps: [] }], shape).ok).toBe(false);
    expect(validateVerification([{ id: 'one', initialization: 'low', sourcePreloads: 'none', steps: [{ id: 'step', actions: [{ kind: 'drive', pin: 'out', value: '0x1' }], expect: [] }] }], shape).ok).toBe(false);
  });

  test('a_refused_case_says_where_what_arrived_and_the_shape', () => {
    const why = (cases: unknown) => { const result = validateVerification(cases, shape); return result.ok ? null : result.message; };
    const good = { id: 'one', initialization: 'low', sourcePreloads: 'none', steps: [{ id: 's', actions: [{ kind: 'drive', pin: 'a', value: '1' }], expect: [{ kind: 'pin', name: 'out', value: '0' }] }] };
    expect(why([good])).toBeNull();
    // What a caller guessing the shape sends.
    expect(why([{ name: 'all pairs', steps: [] }])).toBe(`cases[0].id must be a name of 1 to 80 characters with no control characters; received undefined. ${CASE_SHAPE}`);
    expect(why([{ ...good, initialization: undefined }])).toBe(`cases[0].initialization must be "floating" or "low"; received undefined. ${CASE_SHAPE}`);
    expect(why([{ ...good, sourcePreloads: 'yes' }])).toBe(`cases[0].sourcePreloads must be "current" or "none"; received "yes". ${CASE_SHAPE}`);
    expect(why('[]')).toBe(`cases must be an array of 1 to 128 cases; received "[]". ${CASE_SHAPE}`);
    expect(why([good, good])).toBe('cases[1].id "one" is used by an earlier case. Every case id must differ.');
    const step = (s: unknown) => [{ ...good, steps: [s] }];
    expect(why(step({ assign: { a: '1' }, expect: { out: '1' } }))).toBe('cases[0].steps[0].id must be a name of 1 to 80 characters; received undefined. A step is { id, actions: [...], expect: [...] }, with at least one action or expectation.');
    expect(why(step({ id: 's', actions: [], expect: [] }))).toBe('cases[0].steps[0] has no actions and no expectations. A step is { id, actions: [...], expect: [...] }, with at least one action or expectation.');
    expect(why(step({ id: 's', actions: [{ kind: 'drive', pin: 'out', value: '1' }], expect: [] }))).toBe('cases[0].steps[0].actions[0]: "out" is not a root input pin; it is an output, which cannot be driven. The root inputs: a, b.');
    expect(why(step({ id: 's', actions: [{ kind: 'drive', pin: 'a', value: '2' }], expect: [] }))).toBe('cases[0].steps[0].actions[0]: Pin a is 1 bit wide and takes 0 to 1 (0x1); the value "2" does not fit. Write a value as decimal (5), binary (0b101) or hexadecimal (0x5).');
    expect(why(step({ id: 's', actions: [{ kind: 'set', pin: 'a' }], expect: [] }))).toBe('cases[0].steps[0].actions[0].kind must be "drive", "poke", "clear", "load" or "reset"; received "set".');
    expect(why(step({ id: 's', actions: [{ kind: 'clear', memory: 'ram' }], expect: [] }))).toBe('cases[0].steps[0].actions[0]: "ram" is not a root memory of this circuit. Its root memories: none.');
    expect(why(step({ id: 's', actions: [], expect: [{ kind: 'pin', name: 'y', value: '1' }] }))).toBe('cases[0].steps[0].expect[0]: "y" is not a root pin of this circuit. Its root pins: a, b, out.');
    expect(why(step({ id: 's', actions: [], expect: [{ pin: 'out', value: '1' }] }))).toBe('cases[0].steps[0].expect[0] must be { kind: "pin", name, value } or { kind: "memory", name, address, value }; received {"pin":"out","value":"1"}.');
    expect(why(step({ id: 's', actions: [], expect: [{ kind: 'pin', name: 'out', value: 'high' }] }))).toBe('cases[0].steps[0].expect[0]: Pin out: the value "high" is not a number. Write a value as decimal (5), binary (0b101) or hexadecimal (0x5).');
  });

  test('verification_takes_decimal_binary_and_hex_values', async () => {
    const result = await executeVerification('verification:notation', inputs, 'image', [
      { id: 'dec', initialization: 'low', sourcePreloads: 'none', steps: [{ id: 's', actions: [{ kind: 'drive', pin: 'a', value: '1' }, { kind: 'drive', pin: 'b', value: '0b1' }], expect: [{ kind: 'pin', name: 'out', value: '0X1', defined: '1' }] }] },
    ] as VerificationCase[], { create: async () => SimSession.build({ bytes: new Uint8Array([0]), load: async () => stubRuntime(AND_GATE, evaluateAnd) }), now: () => 0, yield: async () => {}, cancelled: () => false }, 1000, false);
    expect(result.summary).toMatchObject({ state: 'passed', passedAssertions: 1, failedAssertions: 0 });
    expect(result.steps[0]?.assertions[0]?.expected.state).toEqual({ value: '0x1', defined: '0x1', width: 1 });
  });

  test('verification_cases_are_independent_steps_are_stateful', async () => {
    const cases: VerificationCase[] = [
      { id: 'low', initialization: 'low', sourcePreloads: 'none', steps: [{ id: 'and', actions: [{ kind: 'drive', pin: 'a', value: '0x1' }, { kind: 'drive', pin: 'b', value: '0x1' }], expect: [{ kind: 'pin', name: 'out', value: '0x1' }] }] },
      { id: 'fresh', initialization: 'floating', sourcePreloads: 'none', steps: [{ id: 'unknown', actions: [], expect: [{ kind: 'pin', name: 'out', value: '0x0', defined: '0x0' }] }] },
    ];
    expect(validateVerification(cases, shape)).toMatchObject({ ok: true, caseCount: 2 });
    const made: ReturnType<typeof stubRuntime>[] = [];
    let time = 0;
    const result = await executeVerification('op', inputs, 'image', cases, {
      create: async () => { const runtime = stubRuntime(AND_GATE, evaluateAnd); made.push(runtime); return SimSession.build({ bytes: new Uint8Array([0]), load: async () => runtime }); },
      now: () => time++, yield: async () => {}, cancelled: () => false,
    }, 100, false);
    expect(result.summary).toMatchObject({ state: 'passed', passedAssertions: 2, failedAssertions: 0 });
    expect(made).toHaveLength(2);
    expect(made.every((runtime) => runtime.destroyed)).toBe(true);
  });

  test('verification_results_are_bounded_and_paged', async () => {
    const cases: VerificationCase[] = [{ id: 'case', initialization: 'low', sourcePreloads: 'none', steps: [{ id: 'one', actions: [], expect: [{ kind: 'pin', name: 'out', value: '0x0' }] }, { id: 'two', actions: [], expect: [{ kind: 'pin', name: 'out', value: '0x0' }] }] }];
    let now = 0;
    const result = await executeVerification('op', inputs, 'image', cases, { create: async () => SimSession.build({ bytes: new Uint8Array([0]), load: async () => stubRuntime(AND_GATE, evaluateAnd) }), now: () => now++, yield: async () => {}, cancelled: () => false }, 100, false);
    const retained = new VerificationResults();
    expect(retained.admit(result)).toBe(true);
    expect(retained.get('op', undefined, 1, 'observation')).toMatchObject({ ok: true, page: { steps: [{ stepId: 'one' }], nextCursor: '1' } });
    expect(retained.get('op', 'wrong', 1, 'observation')).toMatchObject({ ok: false, reason: 'invalid' });
  });
});
