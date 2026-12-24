// What circ_help says when a number is out of range: the valid range, and
// what arrived. Read against the corpus the site ships.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { helpDescriptor } from '../src/scripts/agent-tools/help.ts';
import { KnowledgeClient } from '../src/scripts/knowledge-client.ts';

const root = resolve(import.meta.dir, '../public');
const pointer = JSON.parse(readFileSync(resolve(root, 'agent-reference/manifest.json'), 'utf8')) as { corpusId: string };
const fromDisk = (async (url: string) => new Response(readFileSync(resolve(root, `.${url}`), 'utf8'))) as unknown as typeof fetch;
const client = () => new KnowledgeClient({ manifestUrl: '/agent-reference/manifest.json', corpusId: pointer.corpusId, compilerIdentity: () => null, fetch: fromDisk });
const refusal = (result: Awaited<ReturnType<KnowledgeClient['read']>>) => (result.ok ? null : result.error);

describe('circ_help range refusals', () => {
  test('a read that asks for more than one call gives is told the range and what it sent', async () => {
    expect(refusal(await client().read({ id: 'ref:sim-protocol:commands', maxCodeUnits: 8000 }))).toEqual({ code: 'INVALID_RANGE', retryable: false, message: 'maxCodeUnits must be a whole number from 2 to 4096; received 8000. Leave it out to read 4096 characters, and read a longer record on from the nextOffset the result gives.' });
    expect(refusal(await client().read({ id: 'ref:sim-protocol:commands', offset: -1 }))?.message).toBe('offset must be a whole number from 0; received -1.');
  });

  test('an offset past the end names the length of the record', async () => {
    const error = refusal(await client().read({ id: 'ref:sim-protocol:transport-and-framing', offset: 99999, expectedCorpusId: pointer.corpusId }));
    expect(error?.code).toBe('INVALID_RANGE');
    expect(error?.message).toMatch(/^offset 99999 is past the end of the record, which is \d+ characters long\. Valid offsets are 0 to \d+\.$/);
  });

  test('a search limit out of range is told the range and what it sent', async () => {
    expect(refusal(await client().search({ query: 'sim', limit: 20 }))).toMatchObject({ code: 'INVALID_RANGE', message: 'limit must be a whole number from 1 to 10; received 20. Leave it out for 5 matches, and use nextCursor for more.' });
  });

  test('the schema states both ranges, so the refusal is the second line of defence', () => {
    const properties = (helpDescriptor.inputSchema as { properties: Record<string, { description?: string }> }).properties;
    expect(properties.maxCodeUnits.description).toContain('from 2 to 4096');
    expect(properties.limit.description).toContain('from 1 to 10');
    expect(helpDescriptor.description).toContain('4096');
  });
});
