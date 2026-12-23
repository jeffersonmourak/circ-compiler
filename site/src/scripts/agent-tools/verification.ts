import type { PlaygroundController, ToolDescriptor } from '../playground-contract.ts';
const string = { type: 'string' } as const;
const number = { type: 'number' } as const;
const boolean = { type: 'boolean' } as const;

// The case shape the page accepts (`VerificationCase` in
// `playground-contract.ts`), spelled out so a caller need not guess it.
const value = { type: 'string', description: 'A number as text: decimal (5), binary (0b101) or hexadecimal (0x5).' } as const;
const image = { type: 'string', description: 'A whole memory image as lowercase hexadecimal text, each word in whole bytes.' } as const;
const verificationAction = {
  oneOf: [
    { type: 'object', description: 'Drive one root input pin and let the circuit settle.', properties: { kind: { const: 'drive' }, pin: string, value, defined: value }, required: ['kind', 'pin', 'value'], additionalProperties: false },
    { type: 'object', description: 'Write one word of a root memory.', properties: { kind: { const: 'poke' }, memory: string, address: value, value, defined: value }, required: ['kind', 'memory', 'address', 'value'], additionalProperties: false },
    { type: 'object', description: 'Empty a root memory.', properties: { kind: { const: 'clear' }, memory: string }, required: ['kind', 'memory'], additionalProperties: false },
    { type: 'object', description: 'Load a whole image into a root memory.', properties: { kind: { const: 'load' }, memory: string, hex: image }, required: ['kind', 'memory', 'hex'], additionalProperties: false },
    { type: 'object', description: 'Rebuild the circuit: every signal undefined again, the case images loaded again.', properties: { kind: { const: 'reset' } }, required: ['kind'], additionalProperties: false },
  ],
} as const;
const verificationExpectation = {
  oneOf: [
    { type: 'object', description: 'A pin, input or output, must read this value. Without defined, every bit must be defined.', properties: { kind: { const: 'pin' }, name: string, value, defined: value }, required: ['kind', 'name', 'value'], additionalProperties: false },
    { type: 'object', description: 'A word of a root memory must hold this value.', properties: { kind: { const: 'memory' }, name: string, address: value, value, defined: value }, required: ['kind', 'name', 'address', 'value'], additionalProperties: false },
  ],
} as const;
const verificationStep = {
  type: 'object',
  description: 'A step is { id, actions, expect }: its actions run in order, then every expectation is read. It needs at least one action or one expectation; either list may be empty. State carries from one step of a case to the next.',
  properties: { id: string, actions: { type: 'array', items: verificationAction }, expect: { type: 'array', items: verificationExpectation } },
  required: ['id', 'actions', 'expect'],
  additionalProperties: false,
} as const;
const verificationCases = {
  type: 'array',
  minItems: 1,
  maxItems: 128,
  description: 'One to 128 cases. Each runs in its own fresh session, so cases do not affect each other or the live circuit.',
  items: {
    type: 'object',
    description: 'A case is { id, initialization, sourcePreloads, steps }. Example: { "id": "and", "initialization": "low", "sourcePreloads": "current", "steps": [{ "id": "both high", "actions": [{ "kind": "drive", "pin": "a", "value": "1" }, { "kind": "drive", "pin": "b", "value": "1" }], "expect": [{ "kind": "pin", "name": "y", "value": "1" }] }] }. A circuit that keeps state is checked from floating, with every input driven and its clear exercised before any clock edge: { "id": "clear", "initialization": "floating", "sourcePreloads": "none", "steps": [{ "id": "clr high", "actions": [{ "kind": "drive", "pin": "clk", "value": "0" }, { "kind": "drive", "pin": "d", "value": "1" }, { "kind": "drive", "pin": "clr", "value": "1" }], "expect": [{ "kind": "pin", "name": "q", "value": "0" }] }, { "id": "clr released", "actions": [{ "kind": "drive", "pin": "clr", "value": "0" }], "expect": [{ "kind": "pin", "name": "q", "value": "0" }] }, { "id": "rising edge", "actions": [{ "kind": "drive", "pin": "clk", "value": "1" }], "expect": [{ "kind": "pin", "name": "q", "value": "1" }] }] }.',
    properties: {
      id: { type: 'string', description: 'A name for the case, unique among the cases, at most 80 characters.' },
      initialization: { type: 'string', enum: ['floating', 'low'], description: 'low drives every root input to 0 before the first step; floating leaves them undefined. Neither sets stored state: latches and memory cells start undefined either way.' },
      sourcePreloads: { type: 'string', enum: ['current', 'none'], description: 'current loads the ROM images saved with the project; none starts every memory empty.' },
      images: { type: 'array', maxItems: 16, description: 'Images loaded into root memories before the first step, in place of what sourcePreloads gives them.', items: { type: 'object', properties: { memory: string, hex: image }, required: ['memory', 'hex'], additionalProperties: false } },
      steps: { type: 'array', description: 'The steps, run in order. A step id is unique within its case.', items: verificationStep },
    },
    required: ['id', 'initialization', 'sourcePreloads', 'steps'],
    additionalProperties: false,
  },
} as const;
export const runVerificationDescriptor: ToolDescriptor = { name: 'circ_run_verification', description: 'Run bounded cases in disposable sessions. It never changes live pins, memory, views, storage, or the console.', readOnly: false, inputSchema: { type: 'object', properties: { projectId: string, expectedSourceRevision: string, expectedTargetEpoch: string, expectedArtifactId: string, expectedImageRevision: string, timeoutMs: number, stopOnFailure: boolean, cases: verificationCases }, required: ['projectId', 'expectedSourceRevision', 'expectedTargetEpoch', 'expectedArtifactId', 'expectedImageRevision', 'cases'], additionalProperties: false } };
export const getVerificationDescriptor: ToolDescriptor = { name: 'circ_get_verification', description: 'Read a bounded page of a completed isolated verification result.', readOnly: true, inputSchema: { type: 'object', properties: { operationId: string, cursor: string, limit: number }, required: ['operationId'], additionalProperties: false } };
export function verificationHandlers(controller: PlaygroundController) {
  return {
    run: (input: Record<string, unknown>) => controller.runVerification(input as unknown as Parameters<PlaygroundController['runVerification']>[0]),
    get: (input: Record<string, unknown>) => controller.getVerification(input as Parameters<PlaygroundController['getVerification']>[0]),
  };
}
