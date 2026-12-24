// What the page and the turn service must agree on, held to a hash.
//
// The service that answers `POST /v1/agent/turn` lives in another repository
// (circ-services), which keeps its own copy of three things from this one:
// the wire shape of a turn (`src/scripts/agent/turn-protocol.ts`), the tool
// definitions the model is given (`modelTools` of the catalogue), and the
// account as the two sides spell it (`src/scripts/agent/account-protocol.ts`:
// the addresses, the answer of `GET /v1/me`, the words a sign-in returns
// with, and the version of the privacy policy). That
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
//
// The account shapes have no version of their own. A change to them that an
// older page or service would mishandle is made in two steps: the service
// first accepts both, then the page changes. When POLICY_VERSION changes, the
// service's CIRC_POLICY_VERSION setting must change with it.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { toolDescriptors } from '../src/scripts/agent-tools/catalogue.ts';
import { modelTools } from '../src/scripts/agent/model-tools.ts';
import { AGENT_API_VERSION, MAX_TOOL_RESULT_BYTES } from '../src/scripts/playground-contract.ts';

const WIRE = { apiVersion: 1, protocol: '7540547a9c5900ad', tools: 'ffdf4bc6869f93d9', account: '0ad982ff564b6758' };

const sha = (text: string) => createHash('sha256').update(text).digest('hex').slice(0, 16);
const protocolSource = readFileSync(resolve(import.meta.dir, '../src/scripts/agent/turn-protocol.ts'), 'utf8');
const accountSource = readFileSync(resolve(import.meta.dir, '../src/scripts/agent/account-protocol.ts'), 'utf8');
/** The protocol module without its comments and blank lines: rewording a comment is not a change of shape. */
const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').map((line) => line.replace(/^\s*\/\/.*$/, '').trimEnd()).filter(Boolean).join('\n');
const now = {
  apiVersion: AGENT_API_VERSION as number,
  protocol: sha(`${code(protocolSource)}\n${MAX_TOOL_RESULT_BYTES}`),
  tools: sha(JSON.stringify(modelTools(toolDescriptors))),
  account: sha(code(accountSource)),
};
const STEPS = 'The wire shape the turn service shares changed. Follow the three steps at the top of site/test/agent-wire-shape.test.ts (raise AGENT_API_VERSION if needed, renew the hash, run `bun run sync` in circ-services).';

describe('the wire shape shared with the turn service', () => {
  test('the protocol, the tool definitions and the version are the ones recorded', () => {
    expect({ why: STEPS, ...now }).toEqual({ why: STEPS, ...WIRE });
  });

  test('the account shapes stand alone, and a field, a reason or the policy version changes their hash', () => {
    expect(accountSource).not.toMatch(/^import |\bfrom '/m);
    expect(sha(code(`// reworded\n${accountSource}`))).toBe(now.account);
    for (const [from, to] of [["POLICY_VERSION = '2026-12'", "POLICY_VERSION = '2027-01'"], ["'email_unverified'] as const", "'email_unverified', 'other'] as const"], ['traceText: boolean;', 'traceText?: boolean;']]) {
      expect(accountSource).toContain(from);
      expect(sha(code(accountSource.replace(from, to)))).not.toBe(now.account);
    }
  });

  test('a comment may change without the hash; a limit, a field or a tool description may not', () => {
    expect(sha(code(`// reworded\n${protocolSource}`))).toBe(sha(code(protocolSource)));
    expect(sha(code(protocolSource.replace('MAX_TOOL_ROUNDS = 12', 'MAX_TOOL_ROUNDS = 13')))).not.toBe(sha(code(protocolSource)));
    expect(protocolSource).toContain('MAX_TOOL_ROUNDS = 12');
    const tools = modelTools(toolDescriptors);
    expect(sha(JSON.stringify([{ ...tools[0], description: `${tools[0].description} Changed.` }, ...tools.slice(1)]))).not.toBe(now.tools);
  });
});
