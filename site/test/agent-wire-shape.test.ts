// What the page and the turn service must agree on, held to a hash.
//
// The service that answers `POST /v1/agent/turn` lives in another repository
// (circ-services), which keeps its own copy of two things from this one: the
// wire shape of a turn (`src/scripts/agent/turn-protocol.ts`) and the tool
// definitions the model is given (`modelTools` of the catalogue). That
// repository has a test that fails when its copies are behind; this one makes
// a change here impossible to miss.
//
// When this fails, the wire shape or a tool definition changed. Do three
// things, in this order:
//
//   1. If a service on the old shape would mishandle the new one, or a page
//      on the old shape would mishandle the new service, raise
//      AGENT_API_VERSION in src/scripts/playground-contract.ts. A page and a
//      service on different versions refuse each other (VERSION_MISMATCH).
//   2. Put the hash the failure prints into WIRE below.
//   3. In circ-services, run `bun run sync` and commit what it rewrites.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { toolDescriptors } from '../src/scripts/agent-tools/catalogue.ts';
import { modelTools } from '../src/scripts/agent/model-tools.ts';
import { AGENT_API_VERSION, MAX_TOOL_RESULT_BYTES } from '../src/scripts/playground-contract.ts';

const WIRE = { apiVersion: 1, protocol: 'e5bac8eb8001e14b', tools: 'ffdf4bc6869f93d9' };

const sha = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const protocolSource = readFileSync(resolve(import.meta.dir, '../src/scripts/agent/turn-protocol.ts'), 'utf8');
/** The protocol module without its comments and blank lines: rewording a comment is not a change of shape. */
const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((line) => line.replace(/^\s*\/\/.*$/, '').trimEnd()).filter(Boolean).join('\n');
const now = {
  apiVersion: AGENT_API_VERSION as number,
  protocol: sha(`${code(protocolSource)}\n${MAX_TOOL_RESULT_BYTES}`),
  tools: sha(JSON.stringify(modelTools(toolDescriptors))),
};
const STEPS = 'The wire shape the turn service shares changed. Follow the three steps at the top of site/test/agent-wire-shape.test.ts (raise AGENT_API_VERSION if needed, renew the hash, run `bun run sync` in circ-services).';

describe('the wire shape shared with the turn service', () => {
  test('the protocol, the tool definitions and the version are the ones recorded', () => {
    expect({ why: STEPS, ...now }).toEqual({ why: STEPS, ...WIRE });
  });

  test('a comment may change without the hash; a limit, a field or a tool description may not', () => {
    expect(sha(code(`// reworded\n${protocolSource}`))).toBe(sha(code(protocolSource)));
    expect(sha(code(protocolSource.replace('MAX_TOOL_ROUNDS = 12', 'MAX_TOOL_ROUNDS = 13')))).not.toBe(sha(code(protocolSource)));
    expect(protocolSource).toContain('MAX_TOOL_ROUNDS = 12');
    const tools = modelTools(toolDescriptors);
    expect(sha(JSON.stringify([{ ...tools[0], description: `${tools[0].description} Changed.` }, ...tools.slice(1)]))).not.toBe(now.tools);
  });
});
